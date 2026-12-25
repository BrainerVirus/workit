// Takes down what the person asks for on OpenCode V2 (core hooks/requests.ts has
// the rules): one request to a small model of the session's own provider, beside
// the session, so no turn, no message and no title. The prompt never waits for it.
import {
  endRequests,
  markUnread,
  mayNotAsk,
  nextRequestReading,
  noteRequestMessage,
  REQUEST_TIMEOUT_MS,
  requestFailure,
  requestModel,
  takeRequests,
  undoRequests,
  type HookInput,
} from "@workit-dev/core/hooks";
import { requestsSetting } from "@workit-dev/core/src/core/config";

type ModelRef = { id: string; providerID: string };
type ModelInfo = ModelRef & {
  enabled?: boolean;
  cost?: readonly { input: number; output: number }[];
};
type Session = {
  id: string;
  parentID?: string;
  model?: ModelRef;
  /** When somebody last looked at it on a screen. */
  viewed?: number;
};
/** `answer`: what the agent had said before it. */
type Message = { text: string; id: string; answer: Promise<string | null> };

export type RequestsPort = {
  session(sessionID: string): Promise<Session | null>;
  models(): Promise<readonly ModelInfo[]>;
  /** The agent's last words before the message `messageID`. */
  answerBefore(sessionID: string, messageID: string): Promise<string | null>;
  /** The ids of the messages that a staged undo takes back; none without one. */
  undone(sessionID: string): Promise<readonly string[]>;
  /** Null on a host that has no such call. */
  generate: ((prompt: string, model: ModelRef, signal: AbortSignal) => Promise<string>) | null;
};

/** Older hosts have no such call: then nothing is read. */
type Generate = {
  text(
    input: { prompt: string; model: ModelRef },
    options?: { signal?: AbortSignal },
  ): Promise<{ text: string }>;
};
export const generateIn = (ctx: unknown): Generate | null =>
  (ctx as { experimental?: { generate?: Generate } }).experimental?.generate ?? null;

const MAX_READINGS = 10;

const isPaid = ({ cost = [] }: ModelInfo): boolean =>
  cost.some(({ input, output }) => input > 0 || output > 0);

/** The small model for a session on `model`, or why it has none. */
export const smallModelFor = (
  model: ModelRef | undefined,
  models: readonly ModelInfo[],
): { model: ModelRef } | { why: string } => {
  if (!model) return { why: "the session names no model yet" };
  const { providerID } = model;
  const id = requestModel(providerID);
  if (!id)
    return { why: `no small model is known for ${providerID}; name one in "requestsModels"` };
  const listed = (wanted: string) =>
    models.find((each) => each.providerID === providerID && each.id === wanted);
  const [own, small] = [listed(model.id), listed(id)];
  if (!own || !small || small.enabled === false)
    return { why: `OpenCode does not list ${own ? id : model.id} for ${providerID}` };
  if (isPaid(small) && !isPaid(own)) return { why: `${id} costs, and the session's model is free` };
  return { model: { id, providerID } };
};

const inputOf = (root: string, sessionID: string): HookInput => ({
  host: "opencode",
  cwd: root,
  session: { id: sessionID, agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

const MAX_SESSIONS = 64;

export const createRequests = (
  root: string,
  port: RequestsPort,
  { timeoutMs = REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {},
) => {
  const chains = new Map<string, Promise<void>>();

  const ask = async (prompt: string, model: ModelRef) => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<{ failed: "slow" }>((resolve) => {
        timer = setTimeout(() => resolve({ failed: "slow" }), timeoutMs);
        timer.unref?.();
      });
      const answer = port.generate!(prompt, model, stop.signal).then(
        (text) => ({ text }),
        (error: unknown) => ({ failed: requestFailure(error) }),
      );
      return await Promise.race([answer, late]);
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  };

  const take = async (session: Session, messages: readonly Message[]): Promise<void> => {
    const input = inputOf(root, session.id);
    const small = port.generate
      ? smallModelFor(session.model, await port.models())
      : { why: "this OpenCode has no call beside a session" };
    markUnread(input, "why" in small ? small.why : null);
    if ("why" in small) return;
    const answers = new Map<string, string | null>();
    for (const { text, id, answer: said } of messages) {
      const answer = await said;
      const noted = noteRequestMessage(input, text, { id, answer });
      if (noted) answers.set(noted, answer);
    }
    for (let nth = 0; answers.size && nth < MAX_READINGS; nth++) {
      const { providerID, id } = small.model;
      const out = mayNotAsk(`${providerID}/${id}`, "opencode");
      if (out) return markUnread(input, out);
      const next = nextRequestReading(input, answers);
      if (!next) return;
      const result = await ask(`${next.system}\n\n${next.prompt}`, small.model);
      if (!takeRequests(input, next.message, result)) return;
    }
  };

  /**
   * The first message of a session that no screen has shown yet: `opencode run`
   * sends the same one, and nothing in it says so. It waits until somebody looks
   * at the session, or writes in it again.
   */
  const held = new Map<string, Message[]>();
  const hear = async (sessionID: string, message?: Message): Promise<void> => {
    const session = await port.session(sessionID);
    if (!session || session.parentID !== undefined) return;
    const before = held.get(sessionID);
    if (message && !before && session.viewed === undefined) {
      held.set(sessionID, [message]);
      if (held.size > MAX_SESSIONS) held.delete(held.keys().next().value!);
      return;
    }
    held.delete(sessionID);
    await take(session, [...(before ?? []), ...(message ? [message] : [])]);
  };

  /** What the staged undo of a session takes back, once: the next message commits it. */
  const staged = new Map<string, Promise<readonly string[]>>();
  const undoneIn = async (sessionID: string): Promise<readonly string[]> => {
    const before = staged.get(sessionID);
    staged.delete(sessionID);
    const now = await port.undone(sessionID).catch((): string[] => []);
    return [...((await before) ?? []), ...now];
  };
  const takeBack = (sessionID: string, ids: readonly string[]): void => {
    if (!ids.length) return;
    const left = held.get(sessionID)?.filter(({ id }) => !ids.includes(id));
    if (left?.length === 0) held.delete(sessionID);
    else if (left) held.set(sessionID, left);
    undoRequests(inputOf(root, sessionID), { ids });
  };

  const chain = (sessionID: string, work: () => Promise<void>): Promise<void> => {
    // The first link starts after the host went on.
    const before = chains.get(sessionID) ?? new Promise<void>((go) => setTimeout(go, 0));
    const done: Promise<void> = before
      .then(work)
      .catch(() => {})
      .finally(() => {
        if (chains.get(sessionID) === done) chains.delete(sessionID);
      });
    chains.set(sessionID, done);
    return done;
  };

  return {
    /**
     * The person typed `text`: it is read behind the earlier ones. What comes back
     * ends once it is known whether they undid something, which the host still
     * tells now; `idle` ends with the reading. Never throws.
     */
    typed: async (sessionID: string, text: string, id: string): Promise<void> => {
      if (requestsSetting().mode === "off") {
        void chain(sessionID, async () => endRequests());
        return;
      }
      // Asked for now: a message that is held is read with what came before it.
      const answer = port.answerBefore(sessionID, id).catch(() => null);
      const undone = undoneIn(sessionID);
      void chain(sessionID, async () => {
        takeBack(sessionID, await undone);
        await hear(sessionID, { text, id, answer });
      });
      await Promise.all([answer, undone]);
    },
    /** When all that was typed in the session so far is read or left. */
    idle: async (sessionID: string): Promise<void> => {
      await chains.get(sessionID);
    },
    /**
     * The host's events of an undo. The terminal app commits one before it sends the
     * next message, so the prompt no longer shows it; what it takes back is looked
     * up while it is only staged. Never throws.
     */
    revert: async (sessionID: string, what: "staged" | "cleared" | "committed"): Promise<void> => {
      if (what === "cleared") staged.delete(sessionID);
      else if (what === "staged") {
        staged.set(
          sessionID,
          port.undone(sessionID).catch((): string[] => []),
        );
        if (staged.size > MAX_SESSIONS) staged.delete(staged.keys().next().value!);
      } else {
        const undone = undoneIn(sessionID);
        await chain(sessionID, async () => takeBack(sessionID, await undone));
      }
    },
    /** Somebody looks at the session. Never throws. */
    viewed: async (sessionID: string): Promise<void> => {
      if (held.has(sessionID)) await chain(sessionID, () => hear(sessionID));
    },
  };
};
