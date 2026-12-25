// #654, D1: OpenCode's `subagent` tool takes `model` (providerID/modelID), so
// the plugin's execute.before sets the configured role model on a fresh spawn
// that names none; a registered `workit-<role>` agent already carries its
// model, and a model the spawn names wins unless models.enforce is strict.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { createClaudeDelivery } from "@/packages/workit-opencode/src/v2/injection";
import { applySpawnModel } from "@/packages/workit-opencode/src/v2/spawn-model";
import { markExhausted } from "@/packages/workit-core/src/core/model-fallback";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

let configHome: ConfigHome;
let root: string;
beforeAll(() => {
  configHome = useConfigHome("wk-oc-spawn-model-");
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-oc-spawn-model-cwd-")));
  spawnSync("git", ["init", "-q", "-b", "feature/models"], { cwd: root });
});
afterAll(() => {
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true }));

const config = (models: unknown): void =>
  writeFileSync(path.join(configHome.configDir, "workspaces.json"), JSON.stringify({ models }));

type Hook = (event: any) => Promise<void> | void;

/** The plugin set up against a fake OpenCode V2 context: one lead session, no task. */
const plugin = async () => {
  const toolHooks = new Map<string, Hook>();
  const sessionHooks = new Map<string, Hook>();
  const noop = async () => ({ dispose: async () => {} });
  const ctx = {
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        sessionID === "ses_lead" ? { id: sessionID, location: { directory: root } } : null,
      hook: async (name: string, fn: Hook) => void sessionHooks.set(name, fn),
      context: async () => [],
      synthetic: async () => {},
    },
    skill: {
      list: async () => ({ data: [] }),
      transform: async (fn: (editor: unknown) => void) =>
        fn({
          list: () => [],
          add: () => {},
          get: () => undefined,
          update: () => {},
          remove: () => {},
        }),
    },
    command: {
      list: async () => ({ data: [] }),
      transform: async (fn: (editor: unknown) => void) => fn({ add: () => {} }),
    },
    permission: { hook: noop },
    tool: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({ add: () => {} });
        return { dispose: async () => {} };
      },
      hook: async (name: string, fn: Hook) => void toolHooks.set(name, fn),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (!signal.aborted) await Bun.sleep(5);
            return { done: true, value: undefined };
          },
        }),
      }),
    },
  };
  const teardown = await definition.setup(ctx as never);
  let calls = 0;
  /** One subagent call from the lead: the input the host then runs the tool with. */
  const spawn = async (input: Record<string, unknown>) => {
    const event = { tool: "subagent", sessionID: "ses_lead", id: `call-${++calls}`, input };
    await toolHooks.get("execute.before")!(event);
    return event.input;
  };
  /** What the lead's next context build gains. */
  const nextTurn = async (): Promise<string> => {
    const system: Array<{ type: "text"; text: string }> = [];
    await sessionHooks.get("context")!({ sessionID: "ses_lead", system, messages: [], model: {} });
    return system.map((part) => part.text).join("\n");
  };
  const close = (): void => {
    if (typeof teardown === "function") void teardown();
  };
  return { spawn, nextTurn, close };
};

test("G models.roles.verifier set to an OpenCode provider/model, W the lead spawns a verifier subagent, T the plugin sets that model on the spawn", async () => {
  config({ roles: { verifier: { opencode: "anthropic/claude-sonnet-5-5" } } });
  const host = await plugin();
  try {
    expect(
      await host.spawn({
        agent: "general",
        description: "verify",
        prompt: "ROLE: verifier\nCheck.",
      }),
    ).toMatchObject({ model: "anthropic/claude-sonnet-5-5" });
    expect(await host.nextTurn()).toContain("Workit set anthropic/claude-sonnet-5-5");
    // The registered workit-verifier agent carries the model: nothing to fill or say.
    expect(
      await host.spawn({ agent: "workit-verifier", description: "verify", prompt: "Check." }),
    ).not.toHaveProperty("model");
    expect(await host.nextTurn()).not.toContain("Workit set");
  } finally {
    host.close();
  }
});

test("G a configured verifier model, W the lead passes another model, T the lead's model wins; under enforce strict the configured one wins with a note unless allowLeadOverride", async () => {
  config({ roles: { verifier: { opencode: "openai/gpt-5.5" } } });
  const host = await plugin();
  try {
    expect(
      await host.spawn({
        agent: "workit-verifier",
        prompt: "Check.",
        model: "openai/gpt-5-mini",
      }),
    ).toMatchObject({ model: "openai/gpt-5-mini" });
    expect(await host.nextTurn()).not.toContain("<workit-note>");
    config({ enforce: "strict", roles: { verifier: { opencode: "openai/gpt-5.5" } } });
    const input = await host.spawn({
      agent: "general",
      prompt: "ROLE: verifier\nCheck.",
      model: "openai/gpt-5-mini",
    });
    expect(input).toMatchObject({ model: "openai/gpt-5.5" });
    const note = await host.nextTurn();
    expect(note).toContain("replaced model openai/gpt-5-mini with openai/gpt-5.5");
    expect(note).toContain('set models.enforce "advise"');
    // Delivered once.
    expect(await host.nextTurn()).not.toContain("replaced model");
    config({
      enforce: "strict",
      roles: { verifier: { opencode: "openai/gpt-5.5" } },
      allowLeadOverride: true,
    });
    expect(
      await host.spawn({ agent: "general", prompt: "ROLE: verifier", model: "openai/gpt-5-mini" }),
    ).toMatchObject({ model: "openai/gpt-5-mini" });
  } finally {
    host.close();
  }
});

test("G a model that Workit sets on each spawn, W the lead spawns again, T each request that a spawn follows has it: it is part of that request alone", async () => {
  config({ roles: { default: "a/one", explore: "a/two" } });
  const host = await plugin();
  const spawn = async (agent: string): Promise<string> => {
    await host.spawn({ agent, description: "look", prompt: "Look." });
    return host.nextTurn();
  };
  try {
    expect(await spawn("general")).toContain("Workit set a/one");
    expect(await host.nextTurn()).not.toContain("Workit set");
    expect(await spawn("general")).toContain("Workit set a/one");
    expect(await spawn("explore")).toContain("Workit set a/two");
  } finally {
    host.close();
  }
});

test("G a claude-agent session whose history has a note, W it comes again, also after a restart, T it is not sent; an event is, and so is a note that a compaction took", async () => {
  type Sent = { text: string; metadata: Record<string, unknown> };
  const sent: Sent[] = [];
  const start = () =>
    createClaudeDelivery(root, new Map(), async (message) => void sent.push(message));
  const session = { id: "ses_lead", directory: root };
  const model = { type: "text", text: "Workit set a/one", once: true };
  const event = { type: "text", text: "a worker died" };
  const request = (delivery: ReturnType<typeof start>, messages: Sent[]) =>
    delivery.context(session, { options: { claudeCodeInstructions: "x" }, messages });
  const told = (text: string) => sent.filter((message) => message.text.includes(text)).length;

  const first = start();
  request(first, []);
  await first.update(session, [model, event], "tool");
  // Not in the history yet, but on its way.
  await first.update(session, [model], "tool");
  expect(told("a/one")).toBe(1);
  const restarted = start();
  request(restarted, [...sent]);
  await restarted.update(session, [model, event], "tool");
  expect([told("a/one"), told("a worker died")]).toEqual([1, 2]);
  // An undo took the message that had it, and the note waits for the next one meanwhile.
  await restarted.update(session, [model], "hold");
  request(restarted, []);
  await restarted.update(session, [], "tool");
  expect(told("a/one")).toBe(2);
  request(restarted, sent.slice(-1));
  restarted.compaction(session.id, { options: { claudeCodeInstructions: "x" } });
  request(restarted, []);
  await restarted.update(session, [model], "tool");
  expect(told("a/one")).toBe(3);
});

test("G models.roles.default, W a general spawn with no role, T the default model is applied; a continuation keeps its child's model", async () => {
  config({ roles: { default: { opencode: "openai/gpt-5-mini" } } });
  const host = await plugin();
  try {
    expect(await host.spawn({ agent: "general", prompt: "look around" })).toMatchObject({
      model: "openai/gpt-5-mini",
    });
    const continued = { agent: "general", prompt: "more", sessionID: "ses_child" };
    applySpawnModel(root, { sessionID: "ses_lead", input: continued }, new Map());
    expect(continued).not.toHaveProperty("model");
  } finally {
    host.close();
  }
});

test("G a configured value that is not providerID/modelID, W a verifier spawn runs, T the spawn keeps its own model and the note names the fix", async () => {
  config({ roles: { verifier: "sonnet" } });
  const host = await plugin();
  try {
    const input = await host.spawn({ agent: "general", prompt: "ROLE: verifier" });
    expect(input).not.toHaveProperty("model");
    const note = await host.nextTurn();
    expect(note).toContain("could not apply sonnet");
    expect(note).toContain("workit models show --role verifier");
  } finally {
    host.close();
  }
});

test("G implementer.standard configured under enforce strict, W the lead spawns TIER: urgent with its own model, T the plugin refuses with the tiers and the corrected line; that line and prose get the configured model", async () => {
  config({ enforce: "strict", roles: { implementer: { standard: "openai/mid" } } });
  const host = await plugin();
  try {
    const spawn = (line: string) =>
      host.spawn({
        agent: "workit-implementer",
        description: "slice",
        prompt: `${line}\nWORKTREE: /w/x`,
        model: "openai/lead",
      });
    const refused = await spawn("TIER: urgent").then(
      () => "ran",
      (error: Error) => error.message,
    );
    expect(refused).toContain("TIER: urgent is not a tier");
    expect(refused).toContain("mundane, standard, hard");
    expect(refused).toContain("`TIER: standard`");
    for (const line of ["TIER: standard", "Tier: free users see a banner"])
      expect(await spawn(line), line).toMatchObject({ model: "openai/mid" });
  } finally {
    host.close();
  }
});

test("G a usage limit and two leads in one checkout, W each spawns the role twice, T each hears of the limit once", () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "wk-oc-spawn-model-state-"));
  const saved = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = state;
  try {
    config({ roles: { verifier: { opencode: ["anthropic/claude-sonnet-5", "openai/gpt-5.5"] } } });
    markExhausted("anthropic", new Date(Date.now() + 3_600_000), "limit");
    const hears = ["ses_1", "ses_2", "ses_1", "ses_2"].map((sessionID) => {
      const notes = new Map();
      applySpawnModel(root, { sessionID, input: { agent: "workit-verifier", prompt: "x" } }, notes);
      return JSON.stringify(notes.get(sessionID)).includes("fell back past");
    });
    expect(hears).toEqual([true, true, false, false]);
  } finally {
    if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
    else process.env.WORKIT_STATE_DIR = saved;
    rmSync(state, { recursive: true, force: true });
  }
});
