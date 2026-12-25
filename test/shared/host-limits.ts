// What hosts and providers say when a usage limit is reached, for every test
// that must hold for all of it.

const json = (value: unknown) => ({ body: JSON.stringify(value) });
/** Errors as opencode 2.6.7 keeps them on a failed run; ids are changed. */
export const ERRORS = {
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

/** The error opencode recorded for a subagent that hit the weekly limit. */
export const QUOTA = {
  type: "provider.quota",
  message:
    "You've hit your weekly limit · resets 7pm (America/Santiago) Resets at 12/22/2026, 7:00:00 PM GMT-3.",
  response: { body: '{"status":"rejected","resetsAt":1797976800,"rateLimitType":"seven_day"}' },
  retryAfterMs: 25920829,
};

/** The text, the model that ran, and the mark: its key, what it covers and the window. */
export const LIMIT_TEXTS: Array<[string, string, string, string, string | null]> = [
  [
    "Opus weekly limit reached · resets 7pm (UTC)",
    "claude-agent/opus",
    "claude-agent/opus",
    "family",
    "week",
  ],
  ["You've hit your weekly Opus limit", "claude-agent/opus", "claude-agent/opus", "family", "week"],
  [
    "You've hit your weekly limit · resets 7pm (UTC)",
    "claude-agent/opus",
    "claude-agent",
    "account",
    "week",
  ],
  [
    "5-hour limit reached ∙ resets 3am (UTC)",
    "anthropic/claude-opus-5",
    "anthropic",
    "account",
    "5h",
  ],
  [
    "You've hit your usage limit. Try again in 2 days.",
    "openai/gpt-5.5",
    "openai",
    "account",
    null,
  ],
  [
    "You've hit your usage limit for GPT-5.3-Codex-Spark.",
    "openai/gpt-5.3-codex-spark",
    "openai/gpt-5.3-codex-spark",
    "model",
    null,
  ],
  [
    "You've hit your usage limit for GPT-5.3-Codex-Spark.",
    "openai/gpt-5",
    "openai",
    "unknown",
    null,
  ],
  ["Daily limit reached", "google/gemini-3-pro", "google", "unknown", "day"],
];

/** The text, the model that ran, the key of the mark and the reset, read at noon of 2026-11-03 in Santiago. */
export const PLAN_TEXTS: Array<[string, string, string, string | null]> = [
  [
    "You're out of extra usage · resets 7pm (UTC)",
    "claude-opus-5",
    "anthropic",
    "2026-11-03T19:00:00.000Z",
  ],
  [
    "You're out of extra usage · resets Dec 29 (UTC)",
    "claude-opus-5",
    "anthropic",
    "2026-12-29T00:00:00.000Z",
  ],
  [
    "You're out of usage credits. Run /usage-credits to keep using Opus",
    "claude-opus-5",
    "anthropic/opus",
    null,
  ],
  ["Your organization is out of usage credits.", "claude-opus-5", "anthropic", null],
  ["You've hit your monthly spend limit", "claude-opus-5", "anthropic", null],
  ["The usage limit has been reached", "openai/gpt-5.5", "openai", null],
  [
    "You've reached your weekly usage limit for your plan. Your limit resets at 2026-11-08T13:55:41.339Z. Please wait for the window to reset or upgrade your plan to continue.",
    "commandcode/kimi",
    "commandcode",
    "2026-11-08T13:55:41.339Z",
  ],
];

/** Each of these, and those that other tests quote, with a model that hits it. */
export const ALL_LIMITS: Array<[error: { type?: string; message: string }, model: string]> = [
  [ERRORS.goActive, "opencode/muse-ember-free"],
  [ERRORS.free, "opencode/muse-ember-free"],
  [ERRORS.oldFree, "opencode/muse-ember-free"],
  [ERRORS.go, "opencode-go/kimi-k2"],
  [ERRORS.chatgpt, "openai/gpt-6-sol"],
  [ERRORS.codex, "openai/gpt-5.5"],
  [ERRORS.budget, "opencode/gpt-5.5"],
  [ERRORS.modelBudget, "opencode/gpt-5.5"],
  [ERRORS.opusWeek, "claude-agent/opus"],
  [QUOTA, "claude-agent/sonnet"],
  ...[...LIMIT_TEXTS, ...PLAN_TEXTS].map(([message, model]): [{ message: string }, string] => [
    { message },
    // Claude Code names its model alone.
    model.includes("/") ? model : `anthropic/${model}`,
  ]),
  ...[
    "Free usage limit reached. Connect a provider or subscribe to OpenCode Go.",
    "Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going",
  ].map((message): [{ message: string }, string] => [{ message }, "opencode/muse-ember-free"]),
  ...[
    "Claude AI usage limit reached|4102444800",
    "Claude usage limit reached.",
    "Session limit reached",
    "Opus limit reached: try again later",
    "You're out of extra usage.",
  ].map((message): [{ message: string }, string] => [{ message }, "claude-agent/opus"]),
  ...[
    "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/pricing) or try again in 2 days 3 hours 5 minutes.",
    "You exceeded your current quota (insufficient_quota)",
    "Monthly request limit reached",
  ].map((message): [{ message: string }, string] => [{ message }, "openai/gpt-5.5"]),
];
