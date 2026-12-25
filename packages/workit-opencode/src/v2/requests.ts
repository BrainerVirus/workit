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
  waitingRequests,
  waitingSessions,
  type HookInput,
} from "@workit-dev/core/hooks";
import { requestsSetting } from "@workit-dev/core/src/core/config";
import { unreadHosts, wordsIn } from "@workit-dev/core/src/requests-texts";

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
/** `answer`: what the agent had said before it. `session`: whose it is, asked when it was typed; undefined when the host did not say. */
type Message = {
  text: string;
  id: string;
  answer: Promise<string | null>;
  session: Promise<Session | null | undefined>;
};

export type RequestsPort = {
  /** Null for one that is not this plugin's. Throws when the host does not say. Once `gone` says that the plugin went, it asks for no more than the session itself. */
  session(sessionID: string, gone: AbortSignal): Promise<Session | null>;
  models(): Promise<readonly ModelInfo[]>;
  /** The agent's last words before the message `messageID`. */
  answerBefore(sessionID: string, messageID: string): Promise<string | null>;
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
/** The host's own answers take no longer, so that a reading ends within a minute. */
const HOST_MS = 5_000;
const UNTOLD = "OpenCode did not tell about the session";
const LOST = `Workit was unloaded before it could keep a message: ${UNTOLD} in time`;
/** The prompt waits no longer for the answer before it. */
const PROMPT_MS = 1_000;
/** Nor does the unload, which holds up the host's end and its next start. */
const CLOSE_MS = 1_000;
/**
 * When what still waits is begun again: the second after a claim has ended, the last one over and
 * over, for a limit or a bound that ends later. After a failure the first is left out, so that
 * the three tries outlast a short outage.
 */
const AGAIN_MS = [15_000, 65_000, 300_000] as const;

class Late extends Error {}

/** What `work` gives within `ms`; throws `Late` after that, and also what it throws at once. */
const within = async <T>(ms: number, work: () => Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Late("no answer in time")), ms);
      timer.unref?.();
    });
    return await Promise.race([work(), late]);
  } finally {
    clearTimeout(timer);
  }
};

/** What is left to read in a session. */
type Left = {
  /** Not kept yet: the host did not say whose session it is. */
  messages: Message[];
  /** What the agent had said before each kept one, by its id in the ledger. */
  answers: Map<string, string | null>;
  /** How often it was begun again since the last message that came or was done with. */
  again: number;
  /** The host did not tell of the session: not asked without an end. */
  isUntold?: true;
  timer?: ReturnType<typeof setTimeout>;
};

type Limits = {
  timeoutMs?: number;
  hostMs?: number;
  promptMs?: number;
  closeMs?: number;
  againMs?: readonly number[];
};

export const createRequests = (
  root: string,
  port: RequestsPort,
  {
    timeoutMs = REQUEST_TIMEOUT_MS,
    hostMs = HOST_MS,
    promptMs = PROMPT_MS,
    closeMs = CLOSE_MS,
    againMs = AGAIN_MS,
  }: Limits = {},
) => {
  const chains = new Map<string, Promise<void>>();
  /** The plugin has gone: nothing is read or tried again, and what is typed is only kept. */
  const gone = new AbortController();
  const isGone = (): boolean => gone.signal.aborted;
  /** The sessions whose small model is asked now, and what was typed that is neither kept nor left yet, with its session. */
  const asking = new Set<string>();
  const open = new Map<Message, string>();
  const settle = (messages: readonly Message[]): void => {
    for (const message of messages) open.delete(message);
  };

  const reasonNow = (): string | null => {
    const dir = wordsIn(root);
    return (dir && unreadHosts(dir).find(({ host }) => host === "opencode")?.why) || null;
  };
  let reasonBefore: string | null = null;
  /** Said first and taken back once nothing is open: the host may cut an unload off. */
  const sayLost = (): void => {
    const [[, sessionID] = []] = open;
    const now = sessionID === undefined ? null : reasonNow();
    if (sessionID === undefined || now === LOST) return;
    // That one speaks of an open message too.
    reasonBefore = now === UNTOLD ? null : now;
    markUnread(inputOf(root, sessionID), LOST);
  };
  const unsayLost = (sessionID: string): void => {
    // Another reason since then stays.
    if (isGone() && !open.size && reasonNow() === LOST)
      markUnread(inputOf(root, sessionID), reasonBefore);
  };

  const ask = async (prompt: string, model: ModelRef) => {
    const stop = new AbortController();
    try {
      return { text: await within(timeoutMs, () => port.generate!(prompt, model, stop.signal)) };
    } catch (error) {
      return { failed: error instanceof Late ? ("slow" as const) : requestFailure(error) };
    } finally {
      stop.abort();
    }
  };

  const modelFor = async (
    session: Session,
  ): Promise<{ model: ModelRef } | { why: string; isForNow?: true }> => {
    if (!port.generate) return { why: "this OpenCode has no call beside a session" };
    try {
      return smallModelFor(session.model, await within(hostMs, () => port.models()));
    } catch {
      return { why: "OpenCode did not list its models", isForNow: true };
    }
  };

  const keep = async (
    input: HookInput,
    messages: readonly Message[],
    answers: Left["answers"],
  ): Promise<void> => {
    for (const message of messages) {
      const answer = await message.answer;
      const noted = noteRequestMessage(input, message.text, { id: message.id, answer });
      if (noted) answers.set(noted, answer);
      settle([message]);
    }
  };

  /** True when nothing more is to be read here: the plugin has gone, or the session has no small model. */
  const take = async (
    session: Session,
    messages: readonly Message[],
    now: Pick<Left, "answers" | "again">,
  ): Promise<boolean> => {
    const { answers } = now;
    const input = inputOf(root, session.id);
    if (isGone()) {
      // Left for the next one that reads; a session on the default model may not have named it yet.
      if (!port.generate || (session.model && !requestModel(session.model.providerID)))
        settle(messages);
      else await keep(input, messages, answers);
      return true;
    }
    const small = await modelFor(session);
    if (!isGone()) markUnread(input, "why" in small ? small.why : null);
    if ("why" in small && !small.isForNow) {
      settle(messages);
      return true;
    }
    await keep(input, messages, answers);
    if ("why" in small) return false;
    for (let nth = 0; waitingRequests(input) && nth < MAX_READINGS; nth++) {
      if (isGone()) return true;
      const { providerID, id } = small.model;
      const out = mayNotAsk(`${providerID}/${id}`, "opencode");
      if (out) {
        markUnread(input, out);
        return false;
      }
      const next = nextRequestReading(input, answers);
      if (!next) return false;
      asking.add(session.id);
      const result = await ask(`${next.system}\n\n${next.prompt}`, small.model);
      asking.delete(session.id);
      const before = waitingRequests(input);
      if (!takeRequests(input, next.message, result) && waitingRequests(input) >= before) {
        now.again = Math.max(now.again, 1);
        return false;
      }
      // Read or given up: the next one has its own tries.
      now.again = 0;
    }
    return false;
  };

  /**
   * The first message of a session that no screen has shown yet: `opencode run`
   * sends the same one, and nothing in it says so. It waits until somebody looks
   * at the session, or writes in it again.
   */
  const held = new Map<string, Message[]>();
  const left = new Map<string, Left>();
  let resuming: ReturnType<typeof setTimeout> | undefined;
  const bounded = <T>(map: Map<string, T>, sessionID: string, value: T): void => {
    map.set(sessionID, value);
    if (map.size > MAX_SESSIONS) map.delete(map.keys().next().value!);
  };

  const lookAt = (sessionID: string): Message["session"] =>
    within(hostMs, () => port.session(sessionID, gone.signal)).catch(() => undefined);

  /** What was told of a session with a held message, which somebody looks at now. */
  const seen = async (sessionID: string): Message["session"] => {
    const session = await held.get(sessionID)?.[0]?.session;
    return session && { ...session, viewed: Date.now() };
  };

  /** False when something is left to read. `typed`: what was asked of the host when the message came. */
  const hear = async (
    sessionID: string,
    now: Left,
    typed?: Message["session"],
  ): Promise<boolean> => {
    const session = await (typed ?? (isGone() ? seen(sessionID) : lookAt(sessionID)));
    if (session === undefined) {
      now.isUntold = true;
      // One from before a restart may be of a session that is gone.
      if (!isGone() && now.messages.length) markUnread(inputOf(root, sessionID), UNTOLD);
      return false;
    }
    const messages = now.messages.splice(0);
    if (!session || session.parentID !== undefined) {
      settle(messages);
      return true;
    }
    const before = held.get(sessionID);
    if (messages.length === 1 && !before && session.viewed === undefined) {
      bounded(held, sessionID, messages);
      // No loss is said of it at an unload: each `opencode run` would leave one.
      settle(messages);
      return true;
    }
    held.delete(sessionID);
    return take(session, [...(before ?? []), ...messages], now);
  };

  /** Reads `message` behind what is left of the earlier ones, and begins again by itself for as long as one waits. */
  const read = async (sessionID: string, message?: Message): Promise<void> => {
    const before = left.get(sessionID);
    clearTimeout(before?.timer);
    left.delete(sessionID);
    const now: Left = {
      messages: [...(before?.messages ?? []), ...(message ? [message] : [])],
      answers: before?.answers ?? new Map(),
      again: message ? 0 : (before?.again ?? 0),
    };
    if (await hear(sessionID, now, message?.session)) return;
    if (!now.messages.length && !waitingRequests(inputOf(root, sessionID))) return;
    bounded(left, sessionID, now);
    if (isGone()) return;
    const wait = againMs[now.again] ?? (now.isUntold ? undefined : againMs.at(-1));
    if (wait === undefined) return;
    now.again += 1;
    now.timer = setTimeout(() => void chain(sessionID, () => read(sessionID)), wait);
    now.timer.unref?.();
  };

  const takeBack = (sessionID: string, ids: readonly string[]): void => {
    if (!ids.length) return;
    const stays = ({ id }: Message): boolean => !ids.includes(id);
    const waits = held.get(sessionID)?.filter(stays);
    if (waits?.length === 0) held.delete(sessionID);
    else if (waits) held.set(sessionID, waits);
    const unkept = left.get(sessionID);
    if (unkept) unkept.messages = unkept.messages.filter(stays);
    settle([...open.keys()].filter((message) => ids.includes(message.id)));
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
        unsayLost(sessionID);
      });
    chains.set(sessionID, done);
    return done;
  };

  return {
    /**
     * The person typed `text`: it is read behind the earlier ones. What comes back
     * ends once the answer before it is looked up, or after a second; `idle` with the reading. Never throws.
     * After `stop` it is kept and not read.
     */
    typed: async (sessionID: string, text: string, id: string): Promise<void> => {
      if (requestsSetting().mode === "off") {
        void chain(sessionID, async () => endRequests());
        return;
      }
      // Asked for now: a message that is held is read with what came before it, and one is kept also when the plugin goes meanwhile.
      const session = lookAt(sessionID);
      const answer = within(hostMs, () => port.answerBefore(sessionID, id)).catch(() => null);
      const message = { text, id, answer, session };
      open.set(message, sessionID);
      if (isGone()) sayLost();
      void chain(sessionID, () => read(sessionID, message));
      await within(promptMs, () => answer).catch(() => null);
    },
    /** What waits from before a restart is read by itself, soon after this start. Never throws. */
    resume: (): void => {
      // No timer where nothing waits, as with the setting off.
      if (!waitingSessions(root, "opencode").length) return;
      resuming = setTimeout(() => {
        for (const sessionID of waitingSessions(root, "opencode"))
          if (!left.has(sessionID)) void chain(sessionID, () => read(sessionID));
      }, againMs[0]);
      resuming.unref?.();
    },
    /** When all that was typed in the session so far is read or left. */
    idle: async (sessionID: string): Promise<void> => {
      await chains.get(sessionID);
    },
    /** The person took back the messages `ids` (undo.ts), before the next one is typed. Never throws. */
    undone: (sessionID: string, ids: readonly string[]): Promise<void> =>
      chain(sessionID, async () => takeBack(sessionID, ids)),
    /** Somebody looks at the session. Never throws. */
    viewed: async (sessionID: string): Promise<void> => {
      if (held.has(sessionID)) await chain(sessionID, () => read(sessionID));
    },
    /** The plugin goes: nothing is read or tried again. An answer under way is still taken down, and what was typed is kept or its loss is said: what comes back waits a second at most for the host's answers, and not for the small model. Never throws. */
    stop: async (): Promise<void> => {
      gone.abort();
      clearTimeout(resuming);
      for (const { timer } of left.values()) clearTimeout(timer);
      sayLost();
      const others = [...chains].flatMap(([id, done]) => (asking.has(id) ? [] : [done]));
      // Behind a slow answer, which the host may not wait for. Their own turn finds them kept.
      const behind = [...open].filter(([, sessionID]) => asking.has(sessionID));
      const keepBehind = async (): Promise<void> => {
        for (const [message, sessionID] of behind) {
          const session = await message.session;
          if (session && session.parentID === undefined)
            await take(session, [message], { answers: new Map(), again: 0 });
          else if (session !== undefined) settle([message]);
          unsayLost(sessionID);
        }
      };
      await within(closeMs, () => Promise.all([keepBehind(), ...others])).catch(() => {});
    },
  };
};
