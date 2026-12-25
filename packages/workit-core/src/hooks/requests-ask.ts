// Whether a small model may be asked now (docs/specs/requests.md): never one that
// Workit has marked as out of its usage limit (core/model-fallback.ts). The one
// place that knows of those marks, for both hosts.
import { exhaustionFor } from "../core/model-fallback";

const UNTIL = "is at its usage limit until";

/** Whether `why`, once said by `mayNotAsk`, no longer holds: that limit has ended. */
export const limitIsOver = (why: string): boolean => {
  const [, day, time] = new RegExp(`${UNTIL} (\\S+) (\\d\\d:\\d\\d);`, "u").exec(why) ?? [];
  return day !== undefined && Date.parse(`${day}T${time}`) <= Date.now();
};

/** Why `model` (`provider/model` on OpenCode) may not be asked on `host`; null when it may. */
export const mayNotAsk = (model: string, host: "claude_code" | "opencode"): string | null => {
  try {
    const mark = exhaustionFor(model, host);
    if (!mark) return null;
    return `${model} ${UNTIL} ${new Date(mark.until).toLocaleString("sv").slice(0, 16)}; the messages wait for a day at most`;
  } catch {
    return null;
  }
};
