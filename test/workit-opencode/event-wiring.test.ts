// What OpenCode sends the plugin, replayed through its registered hooks and
// event stream. The payloads are the ones opencode 2.6.x recorded: a skill
// call's input is `{ id }`, and a background subagent that runs out of quota
// ends as `session.execution.failed` long after its launch completed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { exhaustedProviders, LIMITS_FILE } from "@/packages/workit-core/src/core/model-fallback";
import { resolveStateDir } from "@/packages/workit-core/src/core/logger";
import { readLedger, summarizeRow } from "@/packages/workit-core/src/ledger";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { LEAD, addOrder, cleanup, standingRepo } from "@/test/workit-core/hooks/standing-fixture";

const CHILD = "ses_child";
const PROMPT = "ROLE: verifier\nVerify PR 12.";
const SONNET = { id: "sonnet", providerID: "claude-agent" };

let home: ConfigHome;
const teardowns: Array<() => void> = [];
const forgetLimits = () => rmSync(path.join(resolveStateDir(), LIMITS_FILE), { force: true });
beforeEach(() => {
  forgetLimits();
  home = useConfigHome("workit-oc-events-home-");
  writeFileSync(
    path.join(home.configDir, "workspaces.json"),
    JSON.stringify({
      models: { roles: { verifier: { opencode: ["claude-agent/sonnet", "openai/gpt-5.5"] } } },
    }),
  );
});
afterEach(() => {
  for (const stop of teardowns.splice(0)) stop();
  forgetLimits();
  home.restore();
  cleanup();
});

type Hook = (event: any) => Promise<void> | void;
type Facts = { parentID?: string; directory?: string; agent?: string; model?: typeof SONNET };

const until = async (what: string, met: () => boolean): Promise<void> => {
  for (let left = 400; !met(); left--) {
    if (left === 0) throw new Error(`never happened: ${what}`);
    await Bun.sleep(5);
  }
};

/** The plugin on a fake OpenCode: a lead and its verifier child, both on claude-agent/sonnet. */
const boot = async (root: string, facts: Record<string, Facts> = {}) => {
  const hooks = new Map<string, Hook>();
  const on = (domain: string) => async (name: string, fn: Hook) =>
    void hooks.set(`${domain}.${name}`, fn);
  const registry = { list: () => [], get: () => undefined, add() {}, update() {}, remove() {} };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
  };
  const sessions: Record<string, Facts> = {
    [CHILD]: { parentID: LEAD, agent: "workit-verifier", model: SONNET },
    ...facts,
  };
  const sent: Array<{ text: string; metadata: Record<string, unknown> }> = [];
  const host = { send: async (): Promise<void> => {} };
  const events: unknown[] = [];
  let polls = 0;
  const stop = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        model: SONNET,
        ...sessions[sessionID],
        location: { directory: sessions[sessionID]?.directory ?? root },
      }),
      hook: on("session"),
      context: async () => [
        { type: "user", text: `You are a subagent spawned by another session.\n${PROMPT}` },
      ],
      synthetic: async (message: (typeof sent)[number]) => {
        sent.push(message);
        await host.send();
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
          next: async () => {
            polls++;
            while (events.length === 0 && !signal.aborted) await Bun.sleep(1);
            return signal.aborted
              ? { done: true, value: undefined }
              : { done: false, value: events.shift() };
          },
        }),
      }),
    },
  } as never);
  if (typeof stop === "function") teardowns.push(stop);
  const context = async (sessionID: string, text = "hello", options = {}, history: any[] = []) => {
    const event = {
      sessionID,
      agent: "build",
      model: SONNET,
      system: [] as Array<{ type: string; text: string }>,
      messages: [...history, { role: "user", content: [{ type: "text", text }] }],
      tools: {},
      options,
    };
    await hooks.get("session.context")!(event);
    return event.system.map((part) => part.text).join("\n");
  };
  return {
    sent,
    host,
    context,
    emit: async (type: string, data: Record<string, unknown>) => {
      const before = polls;
      events.push({ id: "evt_1", type, durable: { version: 1 }, data });
      await until(`${type} is read`, () => polls > before);
    },
    before: async (tool: string, sessionID: string, input: Record<string, unknown>) => {
      await hooks.get("tool.execute.before")!({ tool, sessionID, id: "toolu_1", input });
      return input;
    },
    after: (sessionID: string) =>
      hooks.get("tool.execute.after")!({
        tool: "read",
        sessionID,
        id: "toolu_2",
        input: { path: "a.txt" },
        status: "completed",
        result: { content: "a" },
      }),
  };
};

test("Given a skill call as the host sends it, When it runs, Then the load is recorded and its nudge is not repeated", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  await plugin.before("skill", LEAD, { id: "workit-shape" });
  await plugin.before("skill", LEAD, { id: "frontend-design" });
  const ledger = readLedger(root);
  const rows = ledger.ok ? ledger.value.rows.filter((row) => row.type === "skill.loaded") : [];
  expect(rows.map((row) => [row.skill, row.actor.host, row.actor.session])).toEqual([
    ["workit-shape", "opencode", LEAD],
  ]);
  expect(summarizeRow(rows[0]).summary).toBe("workit-shape (tool)");
  const ask = "let's brainstorm the cache";
  expect(await plugin.context(LEAD, ask)).not.toContain("looks like workit-shape work");
  // A session that did not load it is nudged.
  expect(await plugin.context("ses_other", ask)).toContain("looks like workit-shape work");
});

/** The error opencode recorded for a subagent that hit the weekly limit. */
const QUOTA = {
  type: "provider.quota",
  message:
    "You've hit your weekly limit · resets 7pm (America/Santiago) Resets at 12/22/2026, 7:00:00 PM GMT-3.",
  response: { body: '{"status":"rejected","resetsAt":1797976800,"rateLimitType":"seven_day"}' },
  retryAfterMs: 25920829,
};
const verifier = () => ({ agent: "workit-verifier", description: "verify", prompt: PROMPT });

test("Given a background worker that dies of a usage limit, When its failure arrives, Then the limit is stored with its reset, the next launch of the role takes the next candidate, and the lead is told once", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  // The role agent already runs on the first candidate.
  expect(await plugin.before("subagent", LEAD, verifier())).not.toHaveProperty("model");
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: QUOTA });
  await until("the limit is recorded", () => exhaustedProviders().length > 0);

  const [limit] = exhaustedProviders();
  expect(limit.provider).toBe("claude-agent");
  const reset = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Santiago",
    hour: "2-digit",
    minute: "2-digit",
  });
  expect(reset.format(new Date(limit.until))).toBe("19:00");
  expect(await plugin.before("subagent", LEAD, verifier())).toHaveProperty(
    "model",
    "openai/gpt-5.5",
  );
  const told = await plugin.context(LEAD);
  expect(told).toContain("subagent workit-verifier died on a usage limit (You've hit your weekly");
  expect(told).toContain("Re-dispatch it once with the same prompt");
  expect(await plugin.context(LEAD)).not.toContain("died on a usage limit");

  // The re-dispatched worker, launched with the same prompt, dies too.
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: QUOTA });
  await Bun.sleep(20);
  expect(await plugin.context(LEAD)).toContain("do not re-dispatch it again");
});

test("Given a quota error whose text names no reset, When it arrives, Then the wait the host gives is the reset", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  const from = Date.now();
  await plugin.emit("session.execution.failed", {
    sessionID: CHILD,
    error: { type: "provider.quota", message: "Out of credits", retryAfterMs: 7_200_000 },
  });
  await until("the limit is recorded", () => exhaustedProviders().length > 0);
  const wait = Date.parse(exhaustedProviders()[0].until) - from;
  expect(wait).toBeGreaterThanOrEqual(7_200_000);
  expect(wait).toBeLessThan(7_260_000);
});

test("Given a crash, a short rate limit, another checkout's child or a success, When it arrives, Then no limit is stored", async () => {
  const { root, slice } = standingRepo();
  const plugin = await boot(root, { ses_far: { parentID: LEAD, directory: slice, model: SONNET } });
  const failures: Array<[string, unknown]> = [
    [CHILD, { type: "unknown", message: "Claude Code process exited with code 143" }],
    [CHILD, { type: "provider.rate-limit", message: "429 slow down", retryAfterMs: 2_000 }],
    ["ses_far", QUOTA],
  ];
  for (const [sessionID, error] of failures)
    await plugin.emit("session.execution.failed", { sessionID, error });
  await plugin.emit("session.execution.succeeded", { sessionID: CHILD });
  await Bun.sleep(50);
  expect(exhaustedProviders()).toEqual([]);
});

test("Given a context send the host has not answered, When more steps come, Then no miss is counted and it is sent once; once accepted, a message no request shows is sent again", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  const step = () => plugin.context(CHILD, "hello", { claudeCodeInstructions: "x" });
  await step();
  addOrder(root, "close every browser tab");
  let accept = () => {};
  plugin.host.send = () => new Promise((resolve) => (accept = resolve));
  const first = plugin.after(CHILD);
  await until("the update is sent", () => plugin.sent.length > 0);
  for (let request = 0; request < 3; request++) await step();
  plugin.host.send = async () => {};
  await plugin.after(CHILD);
  expect(plugin.sent).toHaveLength(1);

  accept();
  await first;
  await step();
  await plugin.after(CHILD);
  expect(plugin.sent).toHaveLength(1);
  await step();
  await plugin.after(CHILD);
  expect(plugin.sent).toHaveLength(2);
});
