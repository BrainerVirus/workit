// A limit lifted early on OpenCode (#655): the host's step events, as opencode
// 2.6.x sends them, end the mark of the provider that answered.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exhaustedProviders, markExhausted } from "@/packages/workit-core/src/core/model-fallback";
import { chooseSpawnModel } from "@/packages/workit-core/src/core/role-models";
import { createV2Lifecycle } from "@/packages/workit-opencode/src/v2/lifecycle";
import { useConfigHome } from "@/test/shared/grant-home";

const choose = (session: string) =>
  chooseSpawnModel(dir, { role: "verifier" }, "opencode", {}, (model) => model, { session });

const saved = process.env.WORKIT_STATE_DIR;
let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-oc-model-limit-")));
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
});
afterEach(() => {
  if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = saved;
  rmSync(dir, { recursive: true, force: true });
});

const MINUTE = 60_000;
const OPUS = { id: "opus", providerID: "claude-agent", variant: "default" };
const keys = () => exhaustedProviders().map((one) => one.provider);

/** One step of a session as the plugin hears it: the request, then its end. */
const hearing = () => {
  const { handleEvent } = createV2Lifecycle({ root: dir, getSession: async () => null });
  let count = 0;
  return async (started: number, over: Record<string, unknown> = {}, model = OPUS) => {
    const step = { sessionID: "ses_a", assistantMessageID: `msg_${++count}` };
    await handleEvent({ type: "session.step.started", data: { ...step, model, started } });
    const end = { finish: "stop", tokens: { input: 9, output: 40, reasoning: 0 } };
    await handleEvent({ type: "session.step.ended", data: { ...step, ...end, ...over } });
  };
};

test("Given claude-agent exhausted for 5 days, When a step sent after the mark is answered, Then the mark is gone", async () => {
  const now = Date.now();
  markExhausted(
    "claude-agent",
    new Date(now + 5 * 24 * 60 * MINUTE),
    "You've hit your weekly limit",
    new Date(now),
  );
  await hearing()(now + 1);
  expect(keys()).toEqual([]);
});

test("Given that mark, When a step began before it, fails, writes no token, belongs to another message or provider, Then the mark stays", async () => {
  const now = Date.now();
  markExhausted(
    "claude-agent",
    new Date(now + 5 * 24 * 60 * MINUTE),
    "You've hit your weekly limit",
    new Date(now),
  );
  const step = hearing();
  await step(now - MINUTE);
  await step(now + 1, { finish: "error" });
  await step(now + 1, { tokens: { input: 0, output: 0, reasoning: 0 } });
  await step(now + 1, { assistantMessageID: "msg_other" });
  await step(now + 1, {}, { ...OPUS, providerID: "anthropic" });
  expect(keys()).toEqual(["claude-agent"]);
});

test("Given a Sonnet limit on claude-agent, When Opus answers, Then it stays until Sonnet does", async () => {
  const now = Date.now();
  markExhausted("claude-agent/sonnet", new Date(now + 60 * MINUTE), "limit", new Date(now));
  const step = hearing();
  await step(now + 1);
  expect(keys()).toEqual(["claude-agent/sonnet"]);
  await step(now + 1, {}, { ...OPUS, id: "sonnet" });
  expect(keys()).toEqual([]);
});

test("Given Anthropic marked 13 hours ago, When a lead whose steps run on another provider spawns, Then one spawn tries it; a lead not heard yet tries nothing", async () => {
  const home = useConfigHome("wk-oc-model-limit-home-");
  try {
    writeFileSync(
      path.join(home.configDir, "workspaces.json"),
      JSON.stringify({ models: { roles: { verifier: ["anthropic/sonnet", "openai/gpt-5.5"] } } }),
    );
    const now = Date.now();
    const text = "You've hit your weekly limit";
    markExhausted("anthropic", new Date(now + 9e8), text, new Date(now - 13 * 60 * MINUTE));
    expect(choose("ses_unheard").model).toBe("openai/gpt-5.5");
    await hearing()(now);
    expect([choose("ses_a").model, choose("ses_a").model]).toEqual([
      "anthropic/sonnet",
      "openai/gpt-5.5",
    ]);
  } finally {
    home.restore();
  }
});
