// Usage limits as OpenCode reports them (#655). `hostLimit` reads the error of a
// failed run by its type and fields: which limit it is, what it covers and until
// when. The types are those of opencode 2.6.7 (`Session.StructuredError`).
//
// A usage limit that is lifted early: a step that began after the mark
// and got an answer ends it (core liftExhausted). The host says with
// `session.step.started` which model a request goes to and when it was sent, and
// with `session.step.ended` that the answer came; a step that fails, is
// interrupted or began before this plugin listened proves nothing.
import { liftExhausted } from "@workit-dev/core/src/core/model-fallback";
import { rememberSessionModel } from "@workit-dev/core/src/core/role-models";
import type { HostLimit } from "@workit-dev/core/src/hooks/model-limit";
import { modelKey } from "@workit-dev/core/src/hooks/model-switch";

type Step = { message: unknown; model: string; began: number };

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** How a step ends whose model answered. */
const ANSWERED: ReadonlySet<unknown> = new Set(["stop", "tool-calls", "length"]);

/** One per plugin: takes the host's events in their order. Never throws. */
export const createTurnWatch = () => {
  /** The step each session is in: one at a time, so this stays small. */
  const steps = new Map<unknown, Step>();
  return ({ type, data }: { type?: string; data?: unknown }): void => {
    if (type !== "session.step.started" && type !== "session.step.ended") return;
    const { sessionID, assistantMessageID, model, started, finish, tokens } = recordOf(data);
    if (type === "session.step.started") {
      const name = modelKey(model);
      if (name) rememberSessionModel(String(sessionID), name);
      if (name && typeof started === "number")
        steps.set(sessionID, { message: assistantMessageID, model: name, began: started });
      else steps.delete(sessionID);
      return;
    }
    const step = steps.get(sessionID);
    steps.delete(sessionID);
    if (!step || step.message !== assistantMessageID || !ANSWERED.has(finish)) return;
    // No token written: no model answered, whatever the text says.
    const { output, reasoning } = recordOf(tokens);
    if (!(Number(output) > 0 || Number(reasoning) > 0)) return;
    try {
      liftExhausted(step.model, "opencode", new Date(step.began));
    } catch {
      // The next answer shows it again.
    }
  };
};

const parsed = (text: unknown): Record<string, unknown> => {
  try {
    return recordOf(JSON.parse(String(text)));
  } catch {
    return {};
  }
};

/** Claude Code's `rateLimitType`, which the claude-agent provider passes on. */
const CLAUDE_WINDOWS: Record<string, HostLimit> = {
  five_hour: { covers: "account", window: "5h" },
  seven_day: { covers: "account", window: "week" },
  seven_day_opus: { covers: "family", family: "opus", window: "week" },
  seven_day_sonnet: { covers: "family", family: "sonnet", window: "week" },
};
const MINUTES: Record<string, string> = { 300: "5h", 1440: "day", 10080: "week" };
/** The meters that count for all models of a ChatGPT plan; another one is of some models. */
const PLAN_METERS: ReadonlySet<unknown> = new Set([undefined, "premium", "codex"]);

/** A spent quota: the provider's own answer says the window. */
const quota = (body: Record<string, unknown>): HostLimit => {
  const error = recordOf(body.error);
  const seconds = Number(body.resetsAt ?? error.resets_at);
  const reset = seconds > 0 ? { resetAt: new Date(seconds * 1000) } : {};
  if (error.type === "FreeUsageLimitError") return { covers: "free", ...reset };
  if (error.type !== "usage_limit_reached")
    return { ...CLAUDE_WINDOWS[String(body.rateLimitType)], ...reset };
  const meter = recordOf(body.headers)["X-Codex-Active-Limit"];
  return {
    covers: PLAN_METERS.has(meter) ? "account" : "unknown",
    window: MINUTES[String(error.limit_window_minutes)] ?? null,
    ...reset,
  };
};

/** Go is a monthly plan: past a month its mark is looked at again. */
const GO_ACTIVE_MS = 30 * 86_400_000;

const goWindow = (name: string): string | null =>
  /week/iu.test(name)
    ? "week"
    : /month/iu.test(name)
      ? "month"
      : /hour|5h|rolling/iu.test(name)
        ? "5h"
        : null;

/** Each type of limit, with the words of its message, for an error that lost its type. */
const LIMITS: Array<{
  type: string;
  words?: RegExp;
  read: (body: Record<string, unknown>, message: string) => HostLimit;
}> = [
  { type: "provider.quota", read: quota },
  {
    type: "provider.go-active",
    words: /\bOpenCode Go is active\b/u,
    read: () => ({
      covers: "free",
      window: null,
      lasting: true,
      resetAt: new Date(Date.now() + GO_ACTIVE_MS),
      reason:
        "OpenCode Go is active on this account, and its free models do not run while it is: use an OpenCode Go model",
    }),
  },
  {
    type: "provider.free-limit",
    words: /\bFree usage limit reached\b/u,
    read: () => ({ covers: "free" }),
  },
  {
    type: "provider.go-limit",
    words: /\bOpenCode Go (?:[\w -]+ )?usage limit reached\b/u,
    read: (body, message) => {
      const name = recordOf(body.metadata).limitName ?? message.split(" usage limit")[0];
      return { covers: "account", window: goWindow(String(name)) };
    },
  },
  {
    type: "provider.chatgpt-limit",
    words: /\bChatGPT usage limit reached\b/u,
    read: () => ({ covers: "account" }),
  },
  {
    type: "provider.chatgpt-workspace-limit",
    words: /\busage limit your ChatGPT workspace admin set\b/u,
    read: () => ({ covers: "account" }),
  },
  {
    type: "provider.budget-limit",
    words: /\bWorkspace usage limit reached\b/u,
    read: () => ({ covers: "paid", window: "month" }),
  },
  {
    type: "provider.model-budget-limit",
    words: /\breached the spend limit for this model\b/u,
    read: () => ({ covers: "model", window: "month" }),
  },
];

/** Types that say nothing of the cause: the text decides. */
const UNSAID: ReadonlySet<unknown> = new Set(["provider.error", "provider.unknown", "unknown"]);

/**
 * What the host says of a limit in a failed run's error: false when its type is
 * another fault (a short rate limit, a bad request), null when it does not say.
 */
export const hostLimit = (error: {
  type?: unknown;
  message: string;
  response?: unknown;
}): HostLimit | null | false => {
  const found = LIMITS.find(({ type, words }) =>
    typeof error.type === "string" ? type === error.type : words?.test(error.message),
  );
  if (found) return found.read(parsed(recordOf(error.response).body), error.message);
  return typeof error.type === "string" && !UNSAID.has(error.type) ? false : null;
};
