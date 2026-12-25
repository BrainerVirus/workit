// OpenCode's claude-agent provider drops what a plugin adds to
// `event.system`; it forwards `event.options.claudeCodeInstructions` and the
// conversation. These suites drive the registered plugin's own hooks with the
// payload shape opencode 2.6.6 sent (captured from an isolated instance).
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { endAway, readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { roomIn } from "@/packages/workit-opencode/src/v2/catch-up-compaction";
import { waitingForPerson } from "@/packages/workit-core/src/needs-you";
import { WORKER_ORDERS } from "@/packages/workit-core/src/worker-orders";
import { LEAD, addOrder, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";

const teardowns: Array<() => void> = [];
let uptime: { mockRestore: () => void } | undefined;
afterEach(() => {
  setSystemTime();
  Reflect.deleteProperty(performance, "timeOrigin");
  uptime?.mockRestore();
  uptime = undefined;
  for (const stop of teardowns.splice(0)) stop();
  endAway(process.env);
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
  description: string;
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

/** What the fake host answers: the session's state, and how it takes a message. */
type Host = {
  model: typeof OTHER;
  send: "accept" | "reject" | "hang";
  time?: { busy?: number; idle?: number };
  /** The session as `ctx.session.context` lists it. */
  stored?: object[];
  revert?: { messageID: string };
  outcome?: string;
};
const RUNNING = { busy: 30, idle: 20 };
const IDLE = { busy: 30, idle: 40 };

const boot = async (root: string, model: typeof OTHER) => {
  const hooks = new Map<string, (event: any) => Promise<void> | void>();
  const sent: Sent[] = [];
  let deliver: (event: unknown) => void = () => {};
  const on = (domain: string) => async (name: string, fn: (event: any) => void) => {
    hooks.set(`${domain}.${name}`, fn);
    return { dispose: async () => {} };
  };
  const registry = { list: () => [], get: () => undefined, add() {}, update() {}, remove() {} };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
  };
  const current: Host = { model, send: "accept" };
  const stop = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        ...(sessionID === CHILD ? { parentID: LEAD } : {}),
        model: current.model,
        time: current.time,
        revert: current.revert,
        outcome: current.outcome,
        location: { directory: root },
      }),
      hook: on("session"),
      context: async () => current.stored ?? [],
      synthetic: async (message: Sent) => {
        if (current.send === "reject") throw new Error("inbox closed");
        if (current.send === "hang") await new Promise(() => {});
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
            new Promise((resolve) => {
              deliver = (value) => resolve({ done: false, value });
              signal.addEventListener("abort", () => resolve({ done: true, value: undefined }));
            }),
        }),
      }),
    },
  } as never);
  if (typeof stop === "function") teardowns.push(stop);
  return {
    sent,
    current,
    /** One event of the host's stream, and time for what it starts to settle. */
    emit: async (event: unknown) => {
      deliver(event);
      await Bun.sleep(50);
    },
    context: async (sessionID: string, messages: Message[] = [user("hello")]) => {
      const event = payload(sessionID, current.model, messages);
      await hooks.get("session.context")!(event);
      return event;
    },
    compaction: async (sessionID: string, messages: Message[] = [user("hello")]) => {
      const event = payload(sessionID, current.model, messages);
      await hooks.get("session.compaction")!(event);
      return event;
    },
    prompt: (sessionID: string, text = "hello", delivery = "steer", messageID = "msg_1") =>
      hooks.get("session.prompt")?.({ sessionID, messageID, prompt: { text }, delivery }),
    /** The host's `question` tool, before it asks or after it returned. */
    question: (when: "before" | "after", sessionID: string, call: Record<string, unknown>) =>
      hooks.get(`tool.execute.${when}`)!({ tool: "question", codemode: false, sessionID, ...call }),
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

/** A sent message as the next request's history shows it. */
const landed = (message: Sent): Message => ({
  ...user(message.text),
  metadata: message.metadata,
});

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
  plugin.current.send = "reject";
  await plugin.tool(CHILD);
  plugin.current.send = "accept";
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
  const old = landed(first.sent[0]);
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

const REVIEW = "please review this PR before we merge";
const NUDGE = `this request ("`;

test("Given a prompt that names a skill's trigger, When an idle claude-agent lead submits it, Then the nudge goes ahead of it once, in the same steer batch", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  plugin.current.time = IDLE;
  await plugin.prompt(LEAD, REVIEW);
  await plugin.context(LEAD);
  await plugin.prompt(LEAD, REVIEW);
  expect(plugin.sent).toHaveLength(1);
  expect(plugin.sent[0].text).toContain(NUDGE);
  expect(plugin.sent[0]).toMatchObject({ delivery: "steer", resume: false });
});

test.each([
  ["queued", { time: IDLE }, "queue"],
  ["steered into a running turn", { time: RUNNING }, "steer"],
  ["sent over a staged undo", { time: IDLE, revert: { messageID: "msg_0" } }, "steer"],
])(
  "Given a changed order and a nudge, When a prompt is %s, Then no message is sent at it and the next tool call sends both once",
  async (_name, host, delivery) => {
    const { root } = standingRepo();
    const plugin = await boot(root, CLAUDE);
    for (const session of [CHILD, LEAD]) await plugin.context(session);
    addOrder(root, "close every browser tab");
    Object.assign(plugin.current, host);
    // Only a lead is nudged, and only a child has standing orders.
    for (const session of [CHILD, LEAD]) await plugin.prompt(session, REVIEW, delivery);
    expect(plugin.sent).toEqual([]);

    plugin.current.time = RUNNING;
    plugin.current.revert = undefined;
    for (const session of [CHILD, CHILD, LEAD, LEAD]) await plugin.tool(session);
    expect(plugin.sent.map((message) => message.sessionID)).toEqual([CHILD, LEAD]);
    expect(plugin.sent[0].text).toContain("new: close every browser tab");
    expect(plugin.sent[1].text).toContain(NUDGE);
  },
);

test("Given a queued prompt held an update, When a steer prompt starts the next turn, Then the update goes with that prompt", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  plugin.current.time = IDLE;
  await plugin.context(CHILD);
  addOrder(root, "close every browser tab");
  await plugin.prompt(CHILD, "one", "queue");
  await plugin.prompt(CHILD, "two");
  expect(plugin.sent).toHaveLength(1);
  expect(plugin.sent[0]).toMatchObject({ delivery: "steer", resume: false });
  expect(plugin.sent[0].text).toContain("new: close every browser tab");
});

test("Given a background tool ends after its session went idle, When an order changed, Then nothing waits in the inbox ahead of a queued prompt", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.context(CHILD);
  addOrder(root, "close every browser tab");
  plugin.current.time = IDLE;
  await plugin.tool(CHILD);
  expect(plugin.sent).toEqual([]);
});

test("Given an undo removed a delivered stop order, When the next turn starts, Then its forwarded text holds the order", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.context(CHILD);
  addOrder(root, "", true);
  await plugin.tool(CHILD);
  const order = landed(plugin.sent[0]);
  const before = await plugin.context(CHILD, [user("hello"), order]);
  expect(before.options.claudeCodeInstructions).not.toContain("Stop now");

  const undone = await plugin.context(CHILD, [user("after the undo")]);
  expect(undone.options.claudeCodeInstructions).toContain("Stop now");
  await plugin.tool(CHILD);
  expect(plugin.sent).toHaveLength(1);
});

test("Given an accepted message that no request ever shows, When two requests went by, Then the next tool call sends it again", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.context(CHILD);
  addOrder(root, "close every browser tab");
  await plugin.tool(CHILD);
  // The first may have been under construction when the message was accepted.
  await plugin.context(CHILD);
  await plugin.tool(CHILD);
  expect(plugin.sent).toHaveLength(1);
  await plugin.context(CHILD);
  await plugin.tool(CHILD);
  expect(plugin.sent).toHaveLength(2);
  expect(plugin.sent[1].text).toContain("new: close every browser tab");
});

test("Given a rejected message with a one-time note, When the next update goes out, Then it carries the note once", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  plugin.current.send = "reject";
  await plugin.prompt(LEAD, REVIEW);
  plugin.current.send = "accept";
  await plugin.context(LEAD);
  await plugin.tool(LEAD);
  await plugin.tool(LEAD);
  expect(plugin.sent).toHaveLength(1);
  expect(plugin.sent[0].text).toContain(NUDGE);
});

test("Given a held note, When the session moves to another provider, Then event.system carries it once", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.prompt(LEAD, REVIEW, "queue");
  plugin.current.model = OTHER;
  expect(systemText(await plugin.context(LEAD))).toContain(NUDGE);
  expect(systemText(await plugin.context(LEAD))).not.toContain(NUDGE);
});

test("Given a host that never answers a message, When a prompt or a tool call waits on it, Then it goes on within the limit", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  await plugin.context(CHILD);
  addOrder(root, "close every browser tab");
  plugin.current.send = "hang";
  const late = new Promise((resolve) => setTimeout(resolve, 4_000, "blocked"));
  const calls = Promise.all([plugin.prompt(CHILD), plugin.prompt(LEAD, REVIEW)]);
  expect(await Promise.race([calls.then(() => "went on"), late])).toBe("went on");
});

test("Given a reloaded plugin whose history holds a note and an offer, When the session goes on, Then neither is cancelled", async () => {
  const { root } = standingRepo();
  const first = await boot(root, CLAUDE);
  await first.prompt(LEAD, REVIEW);
  const note = landed(first.sent[0]);
  note.content[0].text +=
    "\n<workit-note>re-dispatch it</workit-note>\n<workit-history-offer>a task</workit-history-offer>";

  const reloaded = await boot(root, CLAUDE);
  await reloaded.context(LEAD, [note, user("hello")]);
  await reloaded.tool(LEAD);
  await reloaded.prompt(LEAD, "go on");
  expect(reloaded.sent).toEqual([]);
});

test("Given more sessions than the plugin remembers, When one stays in use, Then it keeps its frozen text", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, CLAUDE);
  const before = await plugin.context(CHILD);
  for (let index = 0; index < 255; index++) await plugin.context(`ses_${index}`);
  await plugin.context(CHILD);
  await plugin.context("ses_one_more");
  addOrder(root, "close every browser tab");
  const after = await plugin.context(CHILD);
  expect(after.options.claudeCodeInstructions).toBe(before.options.claudeCodeInstructions);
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

test("Given the prompt hook of any model, When the person types to the lead, Then one person.seen row without the text; a background result, a tool step, a synthetic message or a child's prompt writes none", async () => {
  for (const model of [CLAUDE, OTHER]) {
    const { root } = standingRepo();
    const host = await boot(root, model);
    const seen = () => {
      const ledger = readLedger(root);
      if (!ledger.ok) throw new Error(ledger.error);
      return ledger.value.rows.filter((row) => row.type === "person.seen");
    };
    await host.prompt(CHILD, "build the zebra slice");
    await host.prompt(LEAD, '<background-result kind="subagent">done</background-result>');
    await host.tool(LEAD);
    // A synthetic message reaches the context hook only, never the prompt hook.
    await host.context(LEAD, [user("a synthetic zebra")]);
    expect(seen()).toEqual([]);
    await host.prompt(LEAD, "rename the zebra column");
    await host.prompt(LEAD, "and the other one");
    expect(seen()).toHaveLength(1);
    expect(seen()[0].actor).toEqual({ host: "opencode", session: LEAD, agentId: null });
    expect(JSON.stringify(seen())).not.toContain("zebra");
  }
});

test("Given a typed /wk-* command or a `!` line, When OpenCode reports it, Then one person.seen row without its name; a child's `!` line or an automation's synthetic message writes none", async () => {
  const seen = (root: string) => {
    const ledger = readLedger(root);
    if (!ledger.ok) throw new Error(ledger.error);
    return ledger.value.rows.filter((row) => row.type === "person.seen");
  };
  const command = standingRepo().root;
  // `/wk-ship`, as registerCommands forwards it to the prompt hook.
  await (
    await boot(command, OTHER)
  ).prompt(LEAD, "Load the workit-ship skill with the skill tool and apply it. Arguments: zebra");
  expect(seen(command)).toHaveLength(1);
  expect(JSON.stringify(seen(command))).not.toMatch(/ship|zebra/u);

  const shell = standingRepo().root;
  const host = await boot(shell, OTHER);
  const line = (sessionID: string) => ({
    type: "session.shell.started",
    data: { sessionID, shell: { command: "zebra --token", metadata: { background: true } } },
  });
  await host.emit(line(CHILD));
  await host.emit({ type: "session.synthetic", data: { sessionID: LEAD, text: "run /zebra" } });
  expect(seen(shell)).toEqual([]);
  await host.emit(line(LEAD));
  expect(seen(shell)).toHaveLength(1);
  expect(JSON.stringify(seen(shell))).not.toContain("zebra");
});

test("Given the question tool, When the lead asks, Then the question waits until the tool returns an answer; a child's question or a dismissed one changes nothing", async () => {
  const { root } = standingRepo();
  const host = await boot(root, OTHER);
  const input = {
    questions: [
      {
        header: "Layout",
        question: "Tabs or one page?",
        options: [{ label: "Tabs (Recommended)" }],
      },
      { header: "Name", question: "Which name?", options: [{ label: "Ada" }] },
    ],
  };
  const waiting = () => {
    const read = waitingForPerson(root, null);
    if (!read.ok) throw new Error(read.error);
    return read.value.map((ask) => [ask.session, ask.text, ask.recommend]);
  };
  await host.question("before", CHILD, { input });
  expect(waiting()).toEqual([]);
  await host.question("before", LEAD, { input });
  await host.question("after", LEAD, { input, status: "error", error: { message: "dismissed" } });
  expect(waiting()).toEqual([
    [LEAD, "Tabs or one page?", "Tabs"],
    [LEAD, "Name: Which name?", undefined],
  ]);
  const result = { content: [], metadata: { answers: [[], ["Ada"]] } };
  await host.question("after", LEAD, { input, status: "completed", result });
  expect(waiting()).toEqual([[LEAD, "Tabs or one page?", "Tabs"]]);
});

test("Given an open question, When the person writes, Then every provider's model gets it with its id in one message before the prompt, once per message; a prompt that waits behind a run gets none", async () => {
  for (const model of [CLAUDE, OTHER]) {
    const { root } = standingRepo();
    const host = await boot(root, model);
    await host.context(LEAD);
    await host.prompt(LEAD, "hello", "steer", "msg_0");
    const input = { questions: [{ question: "Tabs or one long page?", options: [] }] };
    await host.question("before", LEAD, { input });
    const told = () =>
      host.sent.filter((message) => message.text.includes("`Settled: <what> [<id>]`"));
    expect(told()).toEqual([]);
    await host.prompt(LEAD, "why is it slow?", "steer", "msg_2");
    await host.prompt(LEAD, "why is it slow?", "steer", "msg_2");
    expect(told()).toHaveLength(1);
    expect(told()[0]).toMatchObject({ sessionID: LEAD, resume: false, delivery: "steer" });
    expect(told()[0].text).toMatch(/\[[0-9a-f]{6}\] "Tabs or one long page\?"/u);
    await host.prompt(LEAD, "and now?", "steer", "msg_3");
    expect(told()).toHaveLength(1);
    await host.compaction(LEAD);
    await host.prompt(LEAD, "go on", "steer", "msg_4");
    expect(told()).toHaveLength(2);
    await host.question("before", LEAD, {
      input: { questions: [{ question: "Which color for the button?", options: [] }] },
    });
    host.current.time = RUNNING;
    await host.prompt(LEAD, "and this?", "steer", "msg_5");
    expect(told()).toHaveLength(2);
  }
});

test("Given a session that begins now and one that ran before, When their requests are built, Then the first says once what waits, to its end, and the other repeats it", async () => {
  for (const model of [CLAUDE, OTHER]) {
    const { root } = standingRepo();
    const contract = async (host: Awaited<ReturnType<typeof boot>>) => {
      const event = await host.context(LEAD);
      return `${event.options.claudeCodeInstructions ?? ""}${systemText(event)}`;
    };
    // The session has the same id under both models.
    rmSync(path.join(process.env.WORKIT_STATE_DIR!, "said-once"), { recursive: true, force: true });
    const old = await boot(root, model);
    old.current.time = IDLE;
    await old.prompt(LEAD);
    expect(await contract(old)).toContain("repeating all that is still open");

    const host = await boot(root, model);
    await host.prompt(LEAD);
    expect(await contract(host)).toContain("Workit keeps it");
    // After a run, a restart and a compaction it is the same session.
    const later = await boot(root, model);
    later.current.time = IDLE;
    await later.prompt(LEAD, "again");
    await later.compaction(LEAD);
    expect(await contract(later)).toContain("Workit keeps it");
  }
});

test("Given an answer that settled an item, When the person takes their message back and writes again, Then the item is open again and the agent is told of it anew", async () => {
  for (const model of [CLAUDE, OTHER]) {
    const { root } = standingRepo();
    const host = await boot(root, model);
    const stored: Record<string, unknown>[] = [];
    host.current.stored = stored;
    const open = () => {
      const read = waitingForPerson(root, null);
      return read.ok ? read.value.map(({ text }) => text) : null;
    };
    let seq = 0;
    /** A run that the message `id` started and that ended with `text`. */
    const run = async (id: string, prompt: string, text: string) => {
      await host.prompt(LEAD, prompt, "steer", id);
      const created = Date.now();
      stored.push(
        { type: "user", id, time: { created }, text: prompt },
        {
          type: "assistant",
          id: `${id}-answer`,
          time: { created: created + 1, completed: created + 1 },
          finish: "stop",
          content: [{ type: "text", text }],
        },
      );
      host.current.time = { busy: created, idle: created + 2 };
      host.current.outcome = "succeeded";
      await host.emit({
        type: "session.execution.succeeded",
        data: { sessionID: LEAD },
        durable: { seq: ++seq },
      });
    };
    await run("msg_1", "hello", "**Needs you**\n1. Tabs or one long page?\n2. Which color?");
    const [tabs] = (() => {
      const read = waitingForPerson(root, null);
      return read.ok ? read.value : [];
    })();
    expect(open()).toEqual(["Tabs or one long page?", "Which color?"]);
    await run("msg_2", "tabs", `Done.\n\nSettled: it is tabs [${tabs.item.slice(0, 6)}]`);
    expect(open()).toEqual(["Which color?"]);
    host.current.revert = { messageID: "msg_2" };
    const before = host.sent.length;
    await host.prompt(LEAD, "wait, tell me more first", "steer", "msg_3");
    expect(open()!.toSorted()).toEqual(["Tabs or one long page?", "Which color?"]);
    // The undo holds messages back; the next one brings what it took.
    host.current.revert = undefined;
    stored.splice(2);
    await host.prompt(LEAD, "and?", "steer", "msg_4");
    expect(
      host.sent
        .slice(before)
        .map(({ text }) => text)
        .join("\n"),
    ).toContain("Tabs or one long page?");
  }
});

/** A session whose three questions are settled one by one, by the answers to msg_2, msg_3 and msg_4. */
const settledOneByOne = async (model: typeof OTHER) => {
  const { root } = standingRepo();
  const host = await boot(root, model);
  const stored: { id: string; [key: string]: unknown }[] = [];
  host.current.stored = stored;
  const open = () => {
    const read = waitingForPerson(root, null);
    return read.ok ? read.value : [];
  };
  let seq = 0;
  const run = async (id: string, text: string) => {
    await host.prompt(LEAD, "go on", "steer", id);
    const created = Date.now();
    stored.push(
      { type: "user", id, time: { created }, text: "go on" },
      {
        type: "assistant",
        id: `${id}-answer`,
        time: { created: created + 1, completed: created + 1 },
        finish: "stop",
        content: [{ type: "text", text }],
      },
    );
    host.current.time = { busy: created, idle: created + 2 };
    host.current.outcome = "succeeded";
    await host.emit({
      type: "session.execution.succeeded",
      data: { sessionID: LEAD },
      durable: { seq: ++seq },
    });
  };
  await run("msg_1", "**Needs you**\n1. Tabs?\n2. Which color?\n3. Which font?");
  const settle = (id: string, item: string) => run(id, `Done.\n\nSettled: ok [${item}]`);
  const items = open().map(({ item }) => item.slice(0, 6));
  for (const [at, item] of items.entries()) await settle(`msg_${at + 2}`, item);
  expect(open()).toEqual([]);
  return {
    host,
    items,
    settle,
    texts: () =>
      open()
        .map(({ text }) => text)
        .toSorted(),
    /** What the host does and says at an undo, a redo and a commit. */
    stage: async (messageID: string) => {
      host.current.revert = { messageID };
      await host.emit({
        type: "session.revert.staged",
        data: { sessionID: LEAD, revert: { messageID } },
      });
    },
    clear: async () => {
      host.current.revert = undefined;
      await host.emit({ type: "session.revert.cleared", data: { sessionID: LEAD } });
    },
    /** Returns the event of it, which may come late. */
    commit: async () => {
      const { messageID } = host.current.revert!;
      host.current.revert = undefined;
      stored.splice(stored.findIndex(({ id }) => id === messageID));
      return () =>
        host.emit({ type: "session.revert.committed", data: { sessionID: LEAD, to: messageID } });
    },
  };
};

test("Given an undo that the host commits before the next message, Then what the undone answers settled is open again, whether the commit's event comes before that message or after it, and the agent is told", async () => {
  for (const model of [CLAUDE, OTHER])
    for (const late of [false, true]) {
      const { host, texts, stage, commit } = await settledOneByOne(model);
      await stage("msg_4");
      expect(texts()).toEqual([]);
      const event = await commit();
      if (!late) {
        await event();
        expect(texts()).toEqual(["Which font?"]);
      }
      const before = host.sent.length;
      await host.prompt(LEAD, "something else", "steer", "msg_5");
      if (late) await event();
      expect(texts()).toEqual(["Which font?"]);
      expect(
        host.sent
          .slice(before)
          .map(({ text }) => text)
          .join("\n"),
      ).toContain("Which font?");
    }
});

test("Given an undo of two messages, or one of them redone, Then only what stays undone is open again; after a full redo nothing is", async () => {
  const two = await settledOneByOne(OTHER);
  await two.stage("msg_4");
  await two.stage("msg_3");
  await (
    await two.commit()
  )();
  expect(two.texts()).toEqual(["Which color?", "Which font?"]);

  const one = await settledOneByOne(OTHER);
  await one.stage("msg_4");
  await one.stage("msg_3");
  await one.stage("msg_4");
  await (
    await one.commit()
  )();
  expect(one.texts()).toEqual(["Which font?"]);

  const none = await settledOneByOne(OTHER);
  await none.stage("msg_3");
  await none.clear();
  await none.host.prompt(LEAD, "go on", "steer", "msg_5");
  expect(none.texts()).toEqual([]);
});

test("Given an undo that the next message commits, When the commit's event comes after an answer settled the item again, Then it stays closed", async () => {
  const { host, items, settle, texts, stage, commit } = await settledOneByOne(OTHER);
  await stage("msg_4");
  await host.prompt(LEAD, "wait", "steer", "msg_5");
  expect(texts()).toEqual(["Which font?"]);
  const event = await commit();
  await settle("msg_6", items[2]);
  await event();
  expect(texts()).toEqual([]);
});

/** The person left 100 minutes ago; since then the agent committed every five minutes and asked one thing. */
const leftAlone = (root: string): void => {
  // The clock stands: a slow runner must not reach the time limit of the overview.
  setSystemTime(new Date());
  // The machine is up for a month, and this process, the host, for one minute.
  uptime ??= spyOn(os, "uptime").mockReturnValue(30 * 86_400);
  Object.defineProperty(performance, "timeOrigin", {
    value: Date.now() - 60_000,
    configurable: true,
  });
  const store = path.join(root, ".git", "workit");
  const at = (ago: number) => new Date(Date.now() - ago * 60_000);
  const row = (ago: number, type: string, rest = {}) =>
    `${JSON.stringify({
      v: 1,
      id: `${type}-${ago}`,
      at: at(ago).toISOString(),
      type,
      actor: { host: "opencode", session: LEAD, agentId: null },
      branch: null,
      head: null,
      observer: "workit_cli",
      ...rest,
    })}\n`;
  const commits = Array.from({ length: 20 }, (_, nth) => row(99 - nth * 5, "commit.recorded"));
  const ask = { item: "a1b2c3d4e5f6", text: "Pick a color", via: "list" };
  mkdirSync(path.join(store, "ledger"), { recursive: true });
  mkdirSync(path.join(store, "hooks"), { recursive: true });
  appendFileSync(
    path.join(store, "ledger", "ledger.jsonl"),
    [row(100, "person.seen"), ...commits, row(2, "needs.asked", ask)].join(""),
  );
  const stamp = path.join(store, "hooks", "person.seen");
  writeFileSync(stamp, "");
  utimesSync(stamp, at(100), at(100));
};
const overviews = (sent: Sent[]) => sent.filter(({ description }) => description.includes("away"));

test("Given a person who is back, When they type, Then one message before the prompt shows the overview and tells any model one line; a child's prompt and the next one show nothing", async () => {
  for (const model of [CLAUDE, OTHER]) {
    const { root } = standingRepo();
    leftAlone(root);
    const host = await boot(root, model);
    host.current.time = IDLE;
    await host.prompt(CHILD, "build the zebra slice");
    expect(overviews(host.sent)).toEqual([]);
    await host.prompt(LEAD, REVIEW);
    await host.prompt(LEAD, "and now?", "steer", "msg_2");
    // With a second message beside it, OpenCode Desktop shows neither.
    expect(host.sent.filter(({ sessionID }) => sessionID === LEAD)).toHaveLength(1);
    const [message] = overviews(host.sent);
    expect(message).toMatchObject({ sessionID: LEAD, delivery: "steer", resume: false });
    // The host started after the work.
    expect(message.description).toMatch(
      /^You were away 1 h 40 min\. Needs you: Pick a color\nThe agent stopped .* and waits for you\.\n\nNeeds you\n {2}1\. Pick a color\n/u,
    );
    expect(message.text).toContain("the user was away 1 h 40 min.");
    expect(message.text).not.toContain("Needs you");
    // What the panel in OpenCode Desktop draws; the model does not get it.
    expect(message.metadata).toMatchObject({
      workitCatchUp: {
        version: 1,
        title: expect.stringContaining("You were away 1 h 40 min."),
        words: { close: "Close" },
        sections: expect.arrayContaining([
          { name: "Needs you", items: [{ mark: "1.", text: "Pick a color" }] },
        ]),
      },
    });
  }
});

test.each([
  ["a queued prompt", "queue", RUNNING],
  ["a prompt during a run", "steer", RUNNING],
  ["a prompt over a staged undo", "steer", IDLE],
])(
  "Given %s of a person who is back, Then the overview waits for the next tool, so it costs no model call",
  async (_name, delivery, time) => {
    for (const model of [CLAUDE, OTHER]) {
      const { root } = standingRepo();
      leftAlone(root);
      const host = await boot(root, model);
      host.current.time = time;
      if (time === IDLE) host.current.revert = { messageID: "msg_0" };
      await host.prompt(LEAD, "hello", delivery);
      expect(host.sent).toEqual([]);
      host.current.revert = undefined;
      host.current.time = RUNNING;
      await host.tool(LEAD);
      await host.tool(LEAD);
      expect(overviews(host.sent)).toHaveLength(1);
    }
  },
);

test("Given an overview that waits for a tool longer than ten minutes, Then it is dropped", async () => {
  for (const [minutes, shown] of [
    [9, 1],
    [11, 0],
  ]) {
    const { root } = standingRepo();
    leftAlone(root);
    const host = await boot(root, OTHER);
    host.current.time = RUNNING;
    await host.prompt(LEAD, "hello");
    setSystemTime(new Date(Date.now() + minutes * 60_000));
    await host.tool(LEAD);
    expect(overviews(host.sent), String(minutes)).toHaveLength(shown);
  }
});

test("Given a person whose first act is a `!` line, Then the overview comes with their next message", async () => {
  const { root } = standingRepo();
  leftAlone(root);
  const host = await boot(root, OTHER);
  await host.emit({
    type: "session.shell.started",
    data: { sessionID: LEAD, shell: { command: "ls", metadata: { background: true } } },
  });
  expect(host.sent).toEqual([]);
  host.current.time = IDLE;
  await host.prompt(LEAD, "go on");
  expect(overviews(host.sent)).toHaveLength(1);
});

const LINES = `## Objective
- Probe

## For the record MARK
- decision: keep the old store (why: the new one is slower).
- rule: never work on a Friday.
`;
/** The summary that answers the request in a compaction's last message. */
const answer = ({ messages }: { messages: Message[] }): string =>
  LINES.replace(
    "MARK",
    /`## For the record (\w+)`/u.exec(messages.at(-1)?.content[0].text ?? "")?.[1] ?? "?",
  );
const ended = (text: string) => ({
  type: "session.compaction.ended",
  data: { sessionID: LEAD, reason: "manual", text },
});
const savedLines = (root: string): string[] => {
  const rows = readLedger(root);
  if (!rows.ok) throw new Error(rows.error);
  return rows.value.rows.flatMap((row) => (row.type === "record.kept" ? [String(row.what)] : []));
};

test.each([
  ["another provider", OTHER],
  ["claude-agent", CLAUDE],
])(
  "Given a compaction on %s, Then its request starts with the bytes of the last one and the lines are asked for behind the last message",
  async (_name, model) => {
    const { root } = standingRepo();
    const plugin = await boot(root, model);
    const history = [user("please review this PR before we merge"), user("go on")];
    const last = await plugin.context(LEAD, structuredClone(history));
    const compaction = await plugin.compaction(LEAD, structuredClone(history));
    expect(JSON.stringify(compaction.system)).toBe(JSON.stringify(last.system));
    expect(compaction.options).toEqual(last.options);
    expect(JSON.stringify(last)).toContain("<workit-contract>");
    expect(compaction.messages.slice(0, -1)).toEqual(history);
    expect(compaction.messages.at(-1)).toMatchObject({ role: "user" });
    expect(compaction.messages.at(-1)?.content[0].text).toMatch(/`## For the record \w{5}`/u);
    // A child asks for nothing.
    expect((await plugin.compaction(CHILD, structuredClone(history))).messages).toEqual(history);
  },
);

test("Given a summary with lines, When its event comes, and comes again, Then they are saved once, and the next prompt brings what the summary does not say, once", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, OTHER);
  const summary = answer(await plugin.compaction(LEAD));
  await plugin.emit(ended(summary));
  await plugin.emit(ended(summary));
  expect(savedLines(root)).toEqual(["keep the old store", "never work on a Friday."]);
  // The next summary no longer says the rule.
  await plugin.compaction(LEAD);
  await plugin.emit(ended("## Objective\n- Probe\n"));
  plugin.current.time = IDLE;
  await plugin.prompt(LEAD);
  await plugin.prompt(LEAD, "again");
  expect(plugin.sent).toHaveLength(1);
  expect(plugin.sent[0]).toMatchObject({ sessionID: LEAD, delivery: "steer", resume: false });
  expect(plugin.sent[0].text).toContain('"never work on a Friday."');
  expect(plugin.sent[0].text).toContain("not a new message of the user");
  expect(plugin.sent[0].text).toContain("not confirmed by the user");
});

test("Given a compaction in the middle of a run, Then the recap comes after the next tool", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, OTHER);
  await plugin.emit(ended(answer(await plugin.compaction(LEAD))));
  await plugin.emit(ended("## Objective\n- Probe\n"));
  plugin.current.time = RUNNING;
  await plugin.tool(LEAD);
  await plugin.tool(LEAD);
  expect(plugin.sent.map(({ text }) => text.includes("never work"))).toEqual([true]);
});

test("Given the last answer's tokens and what came after it, Then the room left is known; without them it is not", () => {
  const answered = {
    type: "assistant",
    tokens: { input: 1_000, output: 500, cache: { read: 20_000, write: 500 } },
  };
  const limits = { context: 32_000 };
  expect(roomIn(limits, [{ type: "user" }, answered])).toBe(10_000);
  expect(roomIn({ ...limits, input: 30_000 }, [answered])).toBe(8_000);
  // The case of a 32k window with 8k of output, where one request went over.
  expect(roomIn({ ...limits, output: 8_000 }, [answered])).toBe(2_000);
  expect(roomIn({ ...limits, input: 30_000, output: 1_000 }, [answered])).toBe(8_000);
  // A large window is compacted with 20,000 left: a reserve of 64,000 must not silence it.
  const full = { ...answered, tokens: { ...answered.tokens, input: 159_000 } };
  expect(roomIn({ context: 200_000, output: 64_000 }, [full])).toBe(12_000);
  const after = roomIn(limits, [answered, { type: "user", text: "x".repeat(9_000) }]) ?? 0;
  expect(Math.abs(after - 7_000)).toBeLessThan(20);
  expect(roomIn(limits, [{ type: "user" }])).toBeUndefined();
  expect(roomIn(undefined, [answered])).toBeUndefined();
});

const COLOR = {
  questions: [
    { question: "Which color for the button?", options: [{ label: "Blue (Recommended)" }] },
  ],
};

test.each([
  ["another provider", OTHER],
  ["claude-agent", CLAUDE],
])(
  "Given the user is away on %s, Then the question tool is refused and the question parked; each session hears it once after a tool, and once that they are back",
  async (_name, model) => {
    const { root } = standingRepo();
    const host = await boot(root, model);
    for (const session of [LEAD, CHILD]) await host.context(session);
    host.current.time = RUNNING;
    setAway(process.env, null);
    await expect(host.question("before", LEAD, { input: COLOR })).rejects.toThrow(
      "Go on with one it does not block: slice a.",
    );
    await expect(host.question("before", CHILD, { input: COLOR })).rejects.toThrow("to your lead");
    const read = waitingForPerson(root, null);
    expect(read.ok && read.value.map((ask) => [ask.session, ask.text, ask.recommend])).toEqual([
      [LEAD, "Which color for the button?", "Blue"],
    ]);
    const told = (session: string, words: string) =>
      host.sent.filter((each) => each.sessionID === session && each.text.includes(words)).length;
    for (const session of [LEAD, CHILD, LEAD, CHILD]) await host.tool(session);
    expect([told(LEAD, "is away since"), told(CHILD, "is away since")]).toEqual([1, 1]);
    expect(host.sent.every(({ delivery, resume }) => delivery === "steer" && !resume)).toBe(true);
    // The person sees how to end it, in the lead's session alone.
    const shown = host.sent.filter(({ description }) => description.includes("workit away --end"));
    expect(shown.map(({ sessionID }) => sessionID)).toEqual([LEAD]);
    // The system prompt stays, so the provider's prompt cache does.
    expect(systemText(await host.context(LEAD))).not.toContain("is away since");
    endAway(process.env);
    for (const session of [LEAD, LEAD]) await host.tool(session);
    expect(told(LEAD, "the user is back")).toBe(1);
    await host.question("before", LEAD, { input: COLOR });
  },
);

test("Given a line that was not delivered, or a compaction, Then the session hears again that the user is away", async () => {
  const { root } = standingRepo();
  const host = await boot(root, OTHER);
  host.current.time = RUNNING;
  setAway(process.env, null);
  host.current.send = "reject";
  await host.tool(LEAD);
  host.current.send = "accept";
  await host.tool(LEAD);
  await host.tool(LEAD);
  expect(host.sent).toHaveLength(1);
  await host.emit(ended("## Objective\n- Probe\n"));
  await host.tool(LEAD);
  expect(host.sent).toHaveLength(2);
  expect(host.sent[1].text).toContain("is away since");
});

test.each([
  ["another provider", OTHER],
  ["claude-agent", CLAUDE],
])(
  "Given the user is away on %s, a compaction and the return, Then the session hears once that they are back, also when the first message did not arrive",
  async (_name, model) => {
    const { root } = standingRepo();
    const host = await boot(root, model);
    for (const session of [LEAD, CHILD]) await host.context(session);
    host.current.time = RUNNING;
    // Nothing to say after a compaction when nobody was away.
    await host.emit(ended("## Objective\n- Probe\n"));
    await host.tool(LEAD);
    setAway(process.env, null);
    await host.tool(LEAD);
    await host.emit(ended("## Objective\n- Probe\n"));
    endAway(process.env);
    host.current.send = "reject";
    await host.tool(LEAD);
    host.current.send = "accept";
    for (const session of [LEAD, LEAD, CHILD]) await host.tool(session);
    const back = host.sent.filter(({ text }) => text.includes("the user is back"));
    expect(back.map(({ sessionID }) => sessionID)).toEqual([LEAD]);
  },
);

test("Given a compaction and a restart of OpenCode right after it, Then the next prompt brings the recap, once", async () => {
  const { root } = standingRepo();
  const first = await boot(root, OTHER);
  await first.emit(ended(answer(await first.compaction(LEAD))));
  for (const stop of teardowns.splice(0)) stop();
  const next = await boot(root, OTHER);
  next.current.time = IDLE;
  await next.prompt(LEAD);
  await next.prompt(LEAD, "again");
  expect(next.sent.map(({ text }) => text.includes('"never work on a Friday."'))).toEqual([true]);
  // Nor does another restart bring it again.
  const last = await boot(root, OTHER);
  last.current.time = IDLE;
  await last.prompt(LEAD);
  expect(last.sent).toEqual([]);
});

test("Given a message of somebody who leaves in the middle of a run, Then the hint how to set it comes after the next tool, once", async () => {
  const { root } = standingRepo();
  const host = await boot(root, OTHER);
  host.current.time = RUNNING;
  await host.prompt(LEAD, "I'm going to lunch, go on");
  expect(host.sent).toEqual([]);
  await host.tool(LEAD);
  await host.tool(LEAD);
  expect(host.sent.map(({ text }) => text.includes("run `workit away` first"))).toEqual([true]);
  expect(readAway()).toBeNull();
});
