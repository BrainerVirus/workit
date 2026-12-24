// A usage limit that is lifted early (#655): a step that began after the mark
// and got an answer ends it (core liftExhausted). The host says with
// `session.step.started` which model a request goes to and when it was sent, and
// with `session.step.ended` that the answer came; a step that fails, is
// interrupted or began before this plugin listened proves nothing.
import { liftExhausted } from "@workit-dev/core/src/core/model-fallback";
import { rememberSessionModel } from "@workit-dev/core/src/core/role-models";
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
