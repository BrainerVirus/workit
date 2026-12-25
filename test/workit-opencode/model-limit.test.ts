// A limit lifted early on OpenCode (#655): the host's step events, as opencode
// 2.6.x sends them, end the mark of the provider that answered.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  exhaustedProviders,
  exhaustionFor,
  markExhausted,
  claimTry,
} from "@/packages/workit-core/src/core/model-fallback";
import { chooseSpawnModel } from "@/packages/workit-core/src/core/role-models";
import {
  injectLeadSwitch,
  observeChildLimit,
  observeSubagentLimit,
  type SpawnNotes,
} from "@/packages/workit-opencode/src/v2/spawn-model";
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
    new Date(now - MINUTE),
  );
  await hearing()(now);
  expect(keys()).toEqual([]);
});

test("Given that mark, When a step began before it, fails, writes no token, belongs to another message or provider, Then the mark stays", async () => {
  const now = Date.now();
  markExhausted(
    "claude-agent",
    new Date(now + 5 * 24 * 60 * MINUTE),
    "You've hit your weekly limit",
    new Date(now - MINUTE),
  );
  const step = hearing();
  await step(now - 2 * MINUTE);
  await step(now, { finish: "error" });
  await step(now, { tokens: { input: 0, output: 0, reasoning: 0 } });
  await step(now, { assistantMessageID: "msg_other" });
  await step(now, {}, { ...OPUS, providerID: "anthropic" });
  expect(keys()).toEqual(["claude-agent"]);
});

test("Given a Sonnet limit on claude-agent, When Opus answers, Then it stays until Sonnet does", async () => {
  const now = Date.now();
  markExhausted(
    "claude-agent/sonnet",
    new Date(now + 60 * MINUTE),
    "limit",
    new Date(now - MINUTE),
  );
  const step = hearing();
  await step(now);
  expect(keys()).toEqual(["claude-agent/sonnet"]);
  await step(now, {}, { ...OPUS, id: "sonnet" });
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

const json = (value: unknown) => ({ body: JSON.stringify(value) });
/** Errors as opencode 2.6.7 keeps them on a failed run; ids are changed. */
const ERRORS = {
  goActive: {
    type: "provider.go-active",
    message: "OpenCode Go is active. Switch to an OpenCode Go model to keep going.",
    status: 429,
    response: json({
      type: "error",
      error: {
        type: "FreeLimitGoActiveError",
        message:
          "Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going",
      },
      metadata: { workspace: "wrk_01TEST", reason: "go_active" },
    }),
    retryAfterMs: 4_314_000,
  },
  free: {
    type: "provider.free-limit",
    message:
      "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
    status: 429,
    response: json({
      type: "error",
      error: { type: "FreeUsageLimitError", message: "Free usage limit reached." },
    }),
    retryAfterMs: 8_550_000,
  },
  oldFree: {
    type: "provider.quota",
    message: "Rate limit exceeded. Please try again later.",
    status: 429,
    response: json({
      type: "error",
      error: { type: "FreeUsageLimitError", message: "Rate limit exceeded." },
    }),
  },
  go: {
    type: "provider.go-limit",
    message:
      "OpenCode Go weekly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.",
    status: 429,
    response: json({
      type: "error",
      error: { type: "GoUsageLimitError" },
      metadata: { workspace: "wrk_01TEST", limitName: "weekly" },
    }),
    retryAfterMs: 200_000_000,
  },
  chatgpt: {
    type: "provider.chatgpt-limit",
    message: "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.",
    status: 429,
    response: json({ error: { code: "subscription_sharing_usage_limit_exceeded" } }),
  },
  codex: {
    type: "provider.quota",
    message: "The usage limit has been reached",
    response: json({
      type: "error",
      error: {
        type: "usage_limit_reached",
        plan_type: "plus",
        resets_at: 4_102_444_800,
        limit_window_minutes: 300,
      },
      status_code: 429,
      headers: { "X-Codex-Active-Limit": "premium" },
    }),
  },
  budget: {
    type: "provider.budget-limit",
    message: "Workspace usage limit reached. Model use is paused until the limit resets.",
    response: json({ error: { type: "BudgetLimitError" }, metadata: { coverage: "all" } }),
  },
  modelBudget: {
    type: "provider.model-budget-limit",
    message: "You've reached the spend limit for this model. Switch models to keep going.",
    response: json({ error: { type: "BudgetLimitError" }, metadata: { coverage: "models" } }),
  },
  opusWeek: {
    type: "provider.quota",
    message: "Claude Code subscription limit reached (seven day opus).",
    response: json({
      status: "rejected",
      resetsAt: 4_102_444_800,
      rateLimitType: "seven_day_opus",
    }),
    retryAfterMs: 25_920_829,
  },
};

/** The run of a session on `model` fails; what its lead is told. */
const fails = async (error: object, model: string, parentID?: string, sessionID = "ses_x") => {
  const [providerID, id] = model.split("/");
  const notes: SpawnNotes = new Map();
  const session = { directory: dir, agent: "general", model: { id, providerID }, parentID };
  await observeChildLimit(
    dir,
    { type: "session.execution.failed", data: { sessionID, error } },
    { getSession: async () => session, messages: async () => [{ type: "user", text: "do x" }] },
    notes,
  );
  return JSON.stringify(notes.get("ses_lead") ?? "");
};
const outOf = (...models: string[]) => models.filter((model) => exhaustionFor(model, "opencode"));

test("Given each limit that OpenCode reports with a type of its own, When a worker dies of it, Then its mark covers the right models until the reset the host names", async () => {
  const minutes = (count: number) => count * MINUTE;
  const free = ["opencode/muse-ember-free", "opencode/nova-free"];
  const cases: Array<[object, string, string, string[], string[], number | null]> = [
    [ERRORS.free, free[0], "opencode/free", free, ["opencode/gpt-5.5"], minutes(142.5)],
    [ERRORS.oldFree, free[0], "opencode/free", free, ["opencode/gpt-5.5"], null],
    [ERRORS.go, "opencode-go/kimi-k2", "opencode-go", ["opencode-go/glm-5"], free, 200_000_000],
    [
      ERRORS.chatgpt,
      "openai/gpt-6-sol",
      "openai",
      ["openai/gpt-6-luna"],
      ["opencode/gpt-5.5"],
      null,
    ],
    [
      ERRORS.budget,
      "opencode/gpt-5.5",
      "opencode/paid",
      ["opencode/gpt-5.5", "opencode/claude-opus-5"],
      free,
      null,
    ],
    [
      ERRORS.modelBudget,
      "opencode/gpt-5.5",
      "opencode/gpt-5.5",
      ["opencode/gpt-5.5"],
      ["opencode/gpt-5", ...free],
      null,
    ],
  ];
  for (const [error, model, key, out, runs, wait] of cases) {
    rmSync(path.join(dir, "state"), { recursive: true, force: true });
    const from = Date.now();
    expect(await fails(error, model, "ses_lead"), key).toContain("died on a usage limit");
    const [mark, ...more] = exhaustedProviders();
    expect([mark?.provider, more.length], key).toEqual([key, 0]);
    expect(outOf(...out, ...runs), key).toEqual(out);
    expect(mark.resetKnown, key).toBe(wait !== null);
    if (wait === null) continue;
    // Between the start of this case and now, however long that is.
    expect(Date.parse(mark.until)).toBeGreaterThanOrEqual(from + wait - 1000);
    expect(Date.parse(mark.until)).toBeLessThanOrEqual(Date.now() + wait + 1000);
  }
});

test("Given a quota whose answer names its window, When a worker dies of it, Then the mark has the exact reset, the window and what it covers", async () => {
  await fails(ERRORS.codex, "openai/gpt-5.5", "ses_lead");
  await fails(ERRORS.opusWeek, "claude-agent/opus", "ses_lead");
  const reset = new Date(4_102_444_800_000).toISOString();
  expect(exhaustedProviders()).toMatchObject([
    { provider: "openai", covers: "account", window: "5h", until: reset },
    { provider: "claude-agent/opus", covers: "family", window: "week", until: reset },
  ]);
});

test("Given OpenCode Go is active, When a free model is refused, Then the free models are out with a reason for people and no daily try, until one answers or Go's end shows as an ordinary limit", async () => {
  const note = await fails(ERRORS.goActive, "opencode/muse-ember-free", "ses_lead");
  expect(note).toContain("use an OpenCode Go model");
  expect(note).not.toContain("exhausted until");
  expect(outOf("opencode/nova-free", "opencode/gpt-5.5", "opencode-go/glm-5")).toEqual([
    "opencode/nova-free",
  ]);
  const [mark] = exhaustedProviders();
  expect(claimTry(mark, new Date(Date.now() + 5 * 24 * 60 * MINUTE))).toBe(false);
  await fails(ERRORS.free, "opencode/muse-ember-free", "ses_lead");
  expect(exhaustedProviders().map((one) => one.lasting)).toEqual([false]);
});

test("Given a lead whose own run dies of a limit, When the failure arrives, Then its provider is marked and nobody is told to send a worker again", async () => {
  expect(await fails(ERRORS.go, "opencode-go/kimi-k2")).toBe('""');
  expect(keys()).toEqual(["opencode-go"]);
});

test("Given a failed call that brings only the message, When it is read, Then the words of the host still say which limit it is", () => {
  const notes: SpawnNotes = new Map();
  const input = { agent: "general", model: "opencode/muse-ember-free" };
  observeSubagentLimit(dir, { sessionID: "ses_lead", input, error: ERRORS.free.message }, notes);
  expect(keys()).toEqual(["opencode/free"]);
});

/** What the next turn of a lead on `model` is told of a switch. */
const told = (sessionID: string, model = "opencode-go/kimi-k2") => {
  const system: Array<{ type: "text"; text: string }> = [];
  injectLeadSwitch(dir, sessionID, model, new Set(), system);
  return system.length > 0;
};

test("Given a lead that hit a limit itself, When its next turn runs, Then it is told to switch only once the limit is hit again; another lead on that provider is told at once", async () => {
  await fails(ERRORS.go, "opencode-go/kimi-k2", undefined, "ses_own");
  expect([told("ses_own"), told("ses_else")]).toEqual([false, true]);
  await Bun.sleep(5);
  await fails(ERRORS.go, "opencode-go/kimi-k2", undefined, "ses_own");
  expect(told("ses_own")).toBe(true);
});

test("Given a lead that hit a limit itself, When a worker dies of it too, Then the lead is told; When its own turn is answered, Then nobody is", async () => {
  await fails(ERRORS.go, "opencode-go/kimi-k2", undefined, "ses_two");
  await Bun.sleep(5);
  await fails(ERRORS.go, "opencode-go/glm-5", "ses_two");
  expect(told("ses_two")).toBe(true);
  await Bun.sleep(5);
  await hearing()(Date.now(), {}, { ...OPUS, id: "kimi-k2", providerID: "opencode-go" });
  expect([told("ses_two"), told("ses_else")]).toEqual([false, false]);
});

test("Given an error typed as another fault, When its text names a plan window, a reset hours away or extra usage, Then it is a limit all the same; a short rate limit is none", async () => {
  const cases: Array<[string, string, boolean]> = [
    ["provider.rate-limit", "You've hit your weekly limit · resets 7pm", true],
    ["provider.invalid-request", "You're out of extra usage.", true],
    ["provider.rate-limit", "Weekly token limit · resets 7pm", true],
    ["provider.rate-limit", "You've hit your usage limit. Try again in 5 hours.", true],
    ["provider.rate-limit", "You've hit your rate limit. Try again in 20s.", false],
    ["provider.rate-limit", "You've hit your usage limit. Try again in 20s.", false],
    ["provider.invalid-request", "You've reached your output token limit.", false],
    ["provider.auth", "Your key is not valid.", false],
    ["provider.error", "You've hit your usage limit.", true],
  ];
  for (const [type, message, counts] of cases) {
    rmSync(path.join(dir, "state"), { recursive: true, force: true });
    await fails({ type, message }, "claude-agent/opus", "ses_lead");
    expect(keys(), `${type}: ${message}`).toEqual(counts ? ["claude-agent"] : []);
  }
});

test("Given a lead whose limit was lifted, When a worker hits a new one later, Then the lead is told at once", async () => {
  await fails(ERRORS.go, "opencode-go/kimi-k2", undefined, "ses_later");
  await Bun.sleep(5);
  await hearing()(Date.now(), {}, { ...OPUS, id: "kimi-k2", providerID: "opencode-go" });
  await fails(ERRORS.go, "opencode-go/glm-5", "ses_later");
  expect(told("ses_later")).toBe(true);
});

test("Given sessions on the default model, which the host's lookup does not name, When their runs die of a limit, Then the mark is of the model of the failed request, or of the last answer after a restart", async () => {
  const dies = (sessionID: string, messages: unknown[]) =>
    observeChildLimit(
      dir,
      { type: "session.execution.failed", data: { sessionID, error: ERRORS.go } },
      { getSession: async () => ({ directory: dir }), messages: async () => messages },
      new Map(),
    );
  const kimi = { id: "kimi-k2", providerID: "opencode-go" };
  const failed = { ...OPUS, providerID: "zen-go", id: "glm-5" };
  await hearing()(Date.now(), { finish: "error" }, failed);
  await dies("ses_a", []);
  await dies("ses_restarted", [
    { type: "assistant", model: OPUS },
    { type: "assistant", model: kimi },
    { type: "user", text: "go on" },
  ]);
  expect(exhaustedProviders().map(({ provider, model }) => [provider, model])).toEqual([
    ["zen-go", "zen-go/glm-5"],
    ["opencode-go", "opencode-go/kimi-k2"],
  ]);
});
