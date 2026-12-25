// How much of a subscription's window is used, where opencode 2.6.7 lets a
// plugin see it (docs/specs/smart-breaks.md, "What a plugin can read"). All of
// it comes with answers that the session gets anyway: no login is read, and no
// usage endpoint is called. An unknown shape reads as nothing.
import type { Reading } from "@workit-dev/core/src/breaks-limit";

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const reading = (window: Reading["window"], used: unknown, seconds: unknown): Reading[] => {
  const [part, reset] = [Number(used ?? Number.NaN), Number(seconds)];
  return Number.isFinite(part) && reset > 0 ? [{ window, used: part, resetsAt: reset * 1000 }] : [];
};

/** The windows that count for every Claude model; one of a single family says nothing of the others. */
const CLAUDE_WINDOWS = { five_hour: "5h", seven_day: "week" } as const;

/**
 * `claude-agent`: `native.rateLimit` of `session.step.ended`, which Claude Code
 * sends with the answer after each change of the numbers.
 */
export const claudeReadings = (native: unknown): Reading[] => {
  const { unifiedWindows, rateLimitType, utilization, resetsAt } = recordOf(
    recordOf(native).rateLimit,
  );
  const windows = recordOf(unifiedWindows);
  const single = { [String(rateLimitType)]: { utilization, resetsAt } };
  return Object.entries(CLAUDE_WINDOWS).flatMap(([name, window]) => {
    const one = recordOf(windows[name] ?? recordOf(single)[name]);
    return reading(window, one.utilization, one.resetsAt);
  });
};

const MINUTES: Readonly<Record<string, Reading["window"]>> = {
  300: "5h",
  1440: "day",
  10080: "week",
};
const codexReading = (percent: unknown, minutes: unknown, reset: unknown): Reading[] =>
  reading(
    MINUTES[String(minutes)] ?? null,
    percent === undefined || percent === null ? undefined : Number(percent) / 100,
    reset,
  );

/** A login with ChatGPT over the websocket: its frame `codex.rate_limits`. */
export const codexFrame = (frame: string): Reading[] => {
  if (!frame.includes('"codex.rate_limits"')) return [];
  try {
    const { type, rate_limits, metered_limit_name: meter } = recordOf(JSON.parse(frame));
    // Another meter is of some models alone.
    if (type !== "codex.rate_limits" || (meter && meter !== "codex")) return [];
    const { primary, secondary } = recordOf(rate_limits);
    return [primary, secondary]
      .map(recordOf)
      .flatMap((one) => codexReading(one.used_percent, one.window_minutes, one.reset_at));
  } catch {
    return [];
  }
};

/** The same over HTTP: headers of the answer. */
export const codexHeaders = (headers: Headers): Reading[] =>
  ["primary", "secondary"].flatMap((name) => {
    const of = (what: string) => headers.get(`x-codex-${name}-${what}`) ?? undefined;
    return codexReading(of("used-percent"), of("window-minutes"), of("reset-at"));
  });
