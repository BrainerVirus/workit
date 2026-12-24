// Takes down what the person asks for on OpenCode V2 (core hooks/requests.ts has
// the rules): one request to a small model of the session's own provider, beside
// the session, so no turn, no message and no title. The prompt never waits for it.
import {
  nextRequestReading,
  noteRequestMessage,
  REQUEST_TIMEOUT_MS,
  requestFailure,
  requestModel,
  takeRequests,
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
type Message = { text: string; id: string };

export type RequestsPort = {
  session(sessionID: string): Promise<Session | null>;
  models(): Promise<readonly ModelInfo[]>;
  lastAnswer(sessionID: string): Promise<string | null>;
  generate(prompt: string, model: ModelRef, signal: AbortSignal): Promise<string>;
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

/** The small model for a session on `model`; null when the host does not have it, or it costs where the session's is free. */
export const smallModelFor = (
  model: ModelRef | undefined,
  models: readonly ModelInfo[],
): ModelRef | null => {
  const id = requestModel(model?.providerID);
  if (!model || !id) return null;
  const listed = (wanted: string) =>
    models.find((each) => each.providerID === model.providerID && each.id === wanted);
  const [own, small] = [listed(model.id), listed(id)];
  if (!own || !small || small.enabled === false || (isPaid(small) && !isPaid(own))) return null;
  return { id, providerID: model.providerID };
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
      const answer = port.generate(prompt, model, stop.signal).then(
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
    const model = smallModelFor(session.model, await port.models());
    const input = inputOf(root, session.id);
    if (!model) return;
    const noted = messages.filter(({ text, id }) => noteRequestMessage(input, text, id));
    if (!noted.length) return;
    const answer = await port.lastAnswer(session.id).catch(() => null);
    for (let nth = 0; nth < MAX_READINGS; nth++) {
      const next = nextRequestReading(input, answer);
      if (!next) return;
      const result = await ask(`${next.system}\n\n${next.prompt}`, model);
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
    /** The person typed `text`: it is read behind the earlier ones. Never throws, and nothing has to wait for it. */
    typed: (sessionID: string, text: string, id: string): Promise<void> =>
      chain(sessionID, async () => {
        if (requestsSetting().mode !== "off") await hear(sessionID, { text, id });
      }),
    /** Somebody looks at the session. Never throws. */
    viewed: async (sessionID: string): Promise<void> => {
      if (held.has(sessionID)) await chain(sessionID, () => hear(sessionID));
    },
  };
};
