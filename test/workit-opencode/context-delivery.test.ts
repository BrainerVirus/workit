// OpenCode's claude-agent provider drops what a plugin adds to
// `event.system`; it forwards `event.options.claudeCodeInstructions` and the
// conversation. These suites drive the registered plugin's own hooks with the
// payload shape opencode 2.6.6 sent (captured from an isolated instance).
import { afterEach, expect, test } from "bun:test";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { WORKER_ORDERS } from "@/packages/workit-core/src/worker-orders";
import { LEAD, addOrder, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";

const teardowns: Array<() => void> = [];
afterEach(() => {
  for (const stop of teardowns.splice(0)) stop();
  cleanup();
});

const CLAUDE = { id: "haiku", providerID: "claude-agent", variant: "default" };
const OTHER = { id: "muse-ember", providerID: "opencode" };
const CHILD = "ses_child";
const INSTRUCTIONS = "# Code Mode\n\nThe tools and namespaces below, and `search`";

type Part = { type: string; text: string; metadata?: unknown };
type Message = { role: string; content: Part[]; metadata?: Record<string, unknown> };
type Sent = {
  sessionID: string;
  text: string;
  metadata: Record<string, unknown>;
  delivery: string;
  resume: boolean;
};

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

/** The context event as the provider's own hook leaves it for the next plugin. */
const payload = (sessionID: string, model: typeof OTHER, messages: Message[]) => ({
  sessionID,
  agent: "build",
  model,
  system: [
    { type: "text", text: "You are an AI agent running in OpenCode, a coding harness." },
    { type: "text", text: "# Your Model\n- Name: Claude Haiku 5.5" },
    {
      type: "text",
      text: INSTRUCTIONS,
      metadata: { experimental: { instructions: [{ key: "core/codemode", text: INSTRUCTIONS }] } },
    },
  ] as Part[],
  messages,
  tools: {},
  options: (model.providerID === "claude-agent"
    ? { claudeCodeAgent: "", claudeCodeInstructions: INSTRUCTIONS }
    : {}) as Record<string, string>,
});

const boot = async (root: string, model: typeof OTHER) => {
  const hooks = new Map<string, (event: any) => Promise<void> | void>();
  const sent: Sent[] = [];
  const on = (domain: string) => async (name: string, fn: (event: any) => void) => {
    hooks.set(`${domain}.${name}`, fn);
    return { dispose: async () => {} };
  };
  const registry = { list: () => [], get: () => undefined, add() {}, update() {}, remove() {} };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
  };
  const current = { model, failSend: false };
  const stop = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        ...(sessionID === CHILD ? { parentID: LEAD } : {}),
        model: current.model,
        location: { directory: root },
      }),
      hook: on("session"),
      context: async () => [],
      synthetic: async (message: Sent) => {
        if (current.failSend) throw new Error("inbox closed");
        sent.push(message);
      },
    },
    skill: domain,
    command: domain,
    permission: { hook: on("permission") },
    shell: { hook: on("shell") },
    tool: { ...domain, hook: on("tool") },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise((resolve) =>
              signal.addEventListener("abort", () => resolve({ done: true, value: undefined })),
            ),
        }),
      }),
    },
  } as never);
  if (typeof stop === "function") teardowns.push(stop);
  return {
    sent,
    current,
    context: async (sessionID: string, messages: Message[] = [user("hello")]) => {
      const event = payload(sessionID, current.model, messages);
      await hooks.get("session.context")!(event);
      return event;
    },
    compaction: async (sessionID: string) => {
      const event = payload(sessionID, current.model, [user("hello")]);
      await hooks.get("session.compaction")!(event);
      return event;
    },
    prompt: (sessionID: string, text = "hello", delivery = "steer") =>
      hooks.get("session.prompt")?.({ sessionID, messageID: "msg_1", prompt: { text }, delivery }),
    tool: (sessionID: string) =>
      hooks.get("tool.execute.after")!({
        tool: "read",
        codemode: false,
        sessionID,
        agent: "build",
        messageID: "msg_1",
        id: "toolu_1",
        input: { path: "a.txt" },
        status: "completed",
        result: { content: "a" },
      }),
  };
};

const count = (text: string, piece: string): number => text.split(piece).length - 1;
const systemText = (event: { system: Part[] }): string =>
  event.system.map((part) => part.text).join("\n");

test("Given a claude-agent lead and child, When their context hook runs, Then the contract and the worker orders land once in the text the provider forwards, and event.system is untouched", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  const lead = await plugin.context(LEAD);
  expect(lead.options.claudeCodeInstructions).toStartWith(`${INSTRUCTIONS}\n\n`);
  expect(count(lead.options.claudeCodeInstructions, "<workit-contract>")).toBe(1);
  expect(lead.options.claudeCodeInstructions).not.toContain(WORKER_ORDERS);
  expect(systemText(lead)).not.toContain("<workit-");

  const child = await plugin.context(CHILD);
  expect(count(child.options.claudeCodeInstructions, WORKER_ORDERS)).toBe(1);
  expect(child.options.claudeCodeInstructions).toContain("<workit-verdict-line>");
  expect(child.options.claudeCodeInstructions).not.toContain("<workit-contract>");
  expect(systemText(child)).not.toContain("<workit-");
});

test("Given any other provider, When the hooks run, Then the context goes to event.system once and no option or message is added", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, OTHER);
  await plugin.prompt(LEAD);
  await plugin.prompt(CHILD);
  const lead = await plugin.context(LEAD);
  expect(count(systemText(lead), "<workit-contract>")).toBe(1);
  const child = await plugin.context(CHILD);
  expect(count(systemText(child), WORKER_ORDERS)).toBe(1);
  addOrder(root, "close every browser tab");
  await plugin.tool(CHILD);
  expect(systemText(await plugin.context(CHILD))).toContain("new: close every browser tab");
  expect(lead.options).toEqual({});
  expect(child.options).toEqual({});
  expect(plugin.sent).toEqual([]);
});

test("Given two claude-agent turns with no change, When the hooks run, Then the forwarded text is byte-identical and no message is sent", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  for (const session of [LEAD, CHILD]) {
    await plugin.prompt(session);
    const first = await plugin.context(session);
    await plugin.tool(session);
    await plugin.prompt(session, "again");
    const second = await plugin.context(session);
    expect(second.options.claudeCodeInstructions).toBe(first.options.claudeCodeInstructions);
  }
  expect(plugin.sent).toEqual([]);
});

test("Given a running claude-agent child, When the lead adds an order, Then the next tool call sends it as one message, without the worker orders, and the forwarded text stays", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  const before = await plugin.context(CHILD);
  addOrder(root, "", true);
  // Parallel tool calls end together.
  await Promise.all([plugin.tool(CHILD), plugin.tool(CHILD)]);
  await plugin.tool(CHILD);
  expect(plugin.sent).toHaveLength(1);
  expect(plugin.sent[0]).toMatchObject({
    sessionID: CHILD,
    metadata: { source: "workit" },
    delivery: "steer",
    resume: false,
  });
  expect(plugin.sent[0].text).toContain("Stop now");
  expect(plugin.sent[0].text).not.toContain(WORKER_ORDERS);
  const after = await plugin.context(CHILD);
  expect(after.options.claudeCodeInstructions).toBe(before.options.claudeCodeInstructions);
});

test("Given the message could not be delivered, When the next tool ends, Then it is sent again", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.context(CHILD);
  addOrder(root, "close every browser tab");
  plugin.current.failSend = true;
  await plugin.tool(CHILD);
  plugin.current.failSend = false;
  await plugin.tool(CHILD);
  expect(plugin.sent).toHaveLength(1);
  expect(plugin.sent[0].text).toContain("new: close every browser tab");
});

test("Given a reloaded plugin whose history ends on an older order message, When the child goes on, Then the fresh copy holds the current orders and one message corrects the history", async () => {
  const { root } = standingRepo();
  const first = await boot(root, CLAUDE);
  await first.context(CHILD);
  addOrder(root, "first order");
  await first.tool(CHILD);
  const old = { ...user(first.sent[0].text), metadata: first.sent[0].metadata };
  addOrder(root, "second order");

  const reloaded = await boot(root, CLAUDE);
  const event = await reloaded.context(CHILD, [user("hello"), old]);
  expect(event.options.claudeCodeInstructions).toContain("new: second order");
  await reloaded.tool(CHILD);
  await reloaded.tool(CHILD);
  expect(reloaded.sent).toHaveLength(1);
  expect(reloaded.sent[0].text).toContain("new: second order");
});

test("Given a claude-agent compaction, When it runs, Then the next request carries a fresh copy with the current orders and sends no message for them", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.context(CHILD);
  addOrder(root, "close every browser tab");
  const compaction = await plugin.compaction(CHILD);
  expect(systemText(compaction)).not.toContain("<workit-");
  const after = await plugin.context(CHILD);
  expect(after.options.claudeCodeInstructions).toContain("new: close every browser tab");
  await plugin.tool(CHILD);
  expect(plugin.sent).toEqual([]);
});

test("Given a session moves from another provider to claude-agent, When its next request is built, Then the contract is forwarded once, with no switch block", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, OTHER);
  await plugin.context(LEAD);
  plugin.current.model = CLAUDE;
  const { options } = await plugin.context(LEAD);
  expect(count(options.claudeCodeInstructions, "<workit-contract>")).toBe(1);
  expect(options.claudeCodeInstructions).not.toContain("<workit-model-switch>");
});

test("Given a queued prompt that names a skill's trigger, When a claude-agent lead submits it, Then the nudge goes ahead of it once, with the prompt's delivery", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.prompt(LEAD, "please review this PR before we merge", "queue");
  await plugin.context(LEAD);
  await plugin.prompt(LEAD, "please review this PR before we merge", "queue");
  expect(plugin.sent).toHaveLength(1);
  expect(plugin.sent[0].text).toContain("workit-review");
  expect(plugin.sent[0]).toMatchObject({ delivery: "queue", resume: false });
});

test("Given a child moves from claude-agent to another provider, When an order changed meanwhile, Then it arrives in event.system only", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.context(CHILD);
  addOrder(root, "close every browser tab");
  plugin.current.model = OTHER;
  await plugin.prompt(CHILD);
  expect(plugin.sent).toEqual([]);
  expect(systemText(await plugin.context(CHILD))).toContain("new: close every browser tab");
});
