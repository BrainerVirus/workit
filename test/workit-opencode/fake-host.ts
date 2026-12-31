// An OpenCode server as the plugin sees it, for a long lead session: its
// messages, children, events and hooks. The shapes are the ones opencode 2.6.7
// sent an isolated instance (docs/specs/after-compaction.md).
import definition from "@/packages/workit-opencode/src/v2/plugin";

export type Message = {
  id?: string;
  role: string;
  content: { type: string; text: string }[];
  metadata?: Record<string, unknown>;
};
export type Child = {
  id: string;
  agent: string;
  title: string;
  outcome?: string;
  time: { created: number; updated: number; busy?: number; idle?: number };
};
type Sent = {
  sessionID: string;
  text: string;
  description: string;
  metadata?: Record<string, unknown>;
  resume?: boolean;
};
type Stored = { type: string; [key: string]: unknown };
export type CardEvent = { session: string; id?: string };
export type CardRpc = Record<"take" | "line" | "close", (input: { id: string }) => Promise<any>> & {
  back: (input: { session: string }) => Promise<unknown>;
};

export const user = (text: string, id?: string): Message => ({
  ...(id ? { id } : {}),
  role: "user",
  content: [{ type: "text", text }],
});
/** What the host puts in the place of all that was compacted. */
export const checkpoint = (id: string, summary: string): Message =>
  user(
    `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n<summary>\n${summary}\n</summary>\n</conversation-checkpoint>`,
    id,
  );
export const textOf = (message: Message | undefined): string => message?.content[0].text ?? "";

export const fakeHost = async (
  root: string,
  lead: string,
  model: Record<string, unknown>,
  /** What the server knows when the plugin starts. */
  known: { stored?: Stored[]; time?: Child["time"] } = {},
  /** The windows of the server: what they do with an event of the catch-up's RPC. Without it the host has none. */
  windows?: (event: CardEvent, rpc: CardRpc) => unknown,
) => {
  const hooks = new Map<string, (event: any) => Promise<void> | void>();
  const on = (domain: string) => async (name: string, fn: (event: any) => void) => {
    hooks.set(`${domain}.${name}`, fn);
    return { dispose: async () => {} };
  };
  type Command = { name: string; execute?: (call: object) => Promise<void> };
  const commands = new Map<string, Command>();
  const registry = {
    list: () => [],
    get: () => undefined,
    add: (one: Command) => void commands.set(one.name, one),
    update() {},
    remove() {},
  };
  const state = {
    model,
    window: 1_000_000,
    children: [] as Child[],
    /** The stored messages since the last compaction. */
    stored: [] as Stored[],
    time: { created: 1, updated: 2, busy: 1, idle: 2 } as Child["time"],
    outcome: "succeeded",
    /** An undo that the next prompt commits. */
    revert: undefined as { messageID: string } | undefined,
    /** The rules that a client wrote into the lead's session. */
    permissions: undefined as object[] | undefined,
    sent: [] as Sent[],
    /** So many of the next messages does the server refuse. */
    refuses: 0,
    compacted: [] as { sessionID: string; delivery?: string }[],
    /** The model the session was put on, by anybody; without one it runs on the default. */
    chosen: undefined as Record<string, unknown> | undefined,
    /** Models the server has besides its default. */
    others: [] as { providerID: string; id: string; name?: string }[],
    providers: [] as { id: string; name: string }[],
    /** What the server calls its models, by id. */
    names: {} as Record<string, string>,
    switched: [] as Record<string, unknown>[],
    /** What the session was on before the last change. */
    previous: undefined as Record<string, unknown> | undefined,
    prompts: [] as { text: string }[],
    /** Runs while the host changes the model: something else happens at the same moment. */
    meanwhile: undefined as (() => void) | undefined,
    ...known,
  };
  let deliver: (event: unknown) => void = () => {};
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
  };
  /** On the default model 2.6.7 names none here, only on each answer. */
  const session = (id: string) => ({
    id,
    time: state.time,
    outcome: state.outcome,
    ...(state.revert ? { revert: state.revert } : {}),
    permissions: state.permissions,
    location: { directory: root },
    ...(id === lead ? { model: state.chosen } : { parentID: lead }),
  });
  let served: CardRpc | undefined;
  const rpc = windows && {
    register: async ({ id }: { id: string }, handlers: CardRpc) => {
      if (id === "workit-catch-up") served = handlers;
      return {
        events: {
          emit: async (_type: string, data: CardEvent) => {
            if (id === "workit-catch-up") void windows(data, handlers);
          },
        },
      };
    },
  };
  const stop = await definition.setup({
    location: { directory: root },
    ...(rpc ? { rpc } : {}),
    session: {
      get: async ({ sessionID }: { sessionID: string }) => session(sessionID),
      list: async ({ parentID }: { parentID?: string }) => ({
        data: parentID === lead ? state.children : parentID ? [] : [session(lead)],
      }),
      hook: on("session"),
      context: async () => state.stored,
      synthetic: async (message: Sent) => {
        if (state.refuses > 0) {
          state.refuses -= 1;
          throw new Error("the session is gone");
        }
        state.sent.push(message);
      },
      compact: async (call: { sessionID: string; delivery?: string }) => {
        state.compacted.push(call);
        return { id: `msg_break_${state.compacted.length}` };
      },
      switchModel: async ({ model: next }: { model: Record<string, unknown> }) => {
        state.meanwhile?.();
        state.switched.push(next);
        state.previous = state.chosen;
        state.chosen = next;
      },
      prompt: async (message: { text: string }) => {
        state.prompts.push(message);
      },
    },
    model: {
      list: async () => ({
        data: [state.model, ...state.others].map((one) => ({
          name: state.names[String(one.id)],
          ...one,
          limit: { context: state.window, output: 8_000 },
        })),
      }),
    },
    provider: { list: async () => ({ data: state.providers }) },
    skill: domain,
    command: domain,
    permission: { hook: on("permission") },
    shell: { hook: on("shell") },
    tool: { ...domain, hook: on("tool") },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise((resolve) => {
              deliver = (value) => resolve({ done: false, value });
              signal.addEventListener("abort", () => resolve({ done: true, value: undefined }));
            }),
        }),
      }),
    },
  } as never);
  const request = (sessionID: string, messages: Message[]) => ({
    sessionID,
    agent: "build",
    model: state.model,
    system: [{ type: "text", text: "You are an AI agent running in OpenCode." }],
    messages: structuredClone(messages),
    tools: {},
    options: (state.model.providerID === "claude-agent"
      ? { claudeCodeAgent: "", claudeCodeInstructions: "# Code Mode" }
      : {}) as Record<string, string>,
  });
  return {
    state,
    /** What a window can ask the catch-up's part of the server. */
    rpc: served,
    /** A call of one of the plugin's tools by the agent. */
    tool: async (name: string, input: unknown): Promise<any> => {
      const { execute } = commands.get(name) as unknown as {
        execute: (input: unknown, tool: object) => Promise<{ content: string }>;
      };
      return JSON.parse((await execute(input, { sessionID: lead })).content);
    },
    stop: typeof stop === "function" ? stop : () => {},
    /** One event of the host's stream, and time for what it starts to settle. */
    emit: async (type: string, data: unknown = {}) => {
      deliver({ type, data });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    /** The messages of one model call as the plugin leaves them. */
    request: async (messages: Message[], sessionID = lead) => {
      const event = request(sessionID, messages);
      await hooks.get("session.context")!(event);
      return event;
    },
    compaction: async (messages: Message[], sessionID = lead) => {
      const event = request(sessionID, messages);
      await hooks.get("session.compaction")!(event);
      return event;
    },
    prompt: async (text: string, messageID: string, delivery = "steer", metadata?: object) =>
      hooks.get("session.prompt")!({
        sessionID: lead,
        messageID,
        prompt: { text },
        delivery,
        metadata,
      }),
    /** A request that the provider refused; the event as the plugin leaves it. */
    refuse: async (
      ran: Record<string, unknown>,
      error: Record<string, unknown>,
      attempt = 2,
      sessionID = lead,
      /** What the host would do by itself. */
      decision: object = { retry: false },
    ) => {
      const event = { sessionID, model: ran, error, attempt, decision };
      await hooks.get("session.retry")!(event);
      return event.decision;
    },
    /** The person types a command of the plugin. */
    command: (name: string, text = "") =>
      commands.get(name)!.execute!({ sessionID: lead, prompt: { text }, delivery: "steer" }),
    /** A frame that the provider's websocket sent. */
    frame: async (frame: object) =>
      hooks.get("session.experimental.ws.receive")!({ frame: JSON.stringify(frame) }),
    idle: async (background: unknown[] = []) =>
      hooks.get("session.experimental.idle")?.({ sessionID: lead, background }),
    shellCall: async (id: string, input: Record<string, unknown>) =>
      hooks.get("tool.execute.before")!({ tool: "shell", sessionID: lead, id, input }),
    /** A tool of the agent returned; the model is asked next. */
    after: async () =>
      hooks.get("tool.execute.after")!({
        tool: "read",
        sessionID: lead,
        id: "toolu_1",
        input: { path: "a.txt" },
        status: "completed",
        result: { content: "a" },
      }),
    question: async (question: string) =>
      hooks.get("tool.execute.before")!({
        tool: "question",
        sessionID: lead,
        input: { questions: [{ question, options: [] }] },
      }),
  };
};
