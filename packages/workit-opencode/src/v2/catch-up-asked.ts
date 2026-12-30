// `/workit-catch-up` in OpenCode: the person's text on the screen, without a model turn.
import { catchUpNow, noteAsked } from "@workit-dev/core/src/hooks/catch-up-show";
import { runningNow } from "@workit-dev/core/src/catch-up-running";
import { hookInput } from "./skills";

/** The text of `workit catch-up` could not be read: the ledger is busy, or there is none. */
const NONE = "Workit could not read the catch-up. In a terminal: workit catch-up";

export const createAsked = (
  root: string,
  /** Puts a message on the person's screen; the model reads `note` of it with the next one of theirs. */
  put: (sessionID: string, description: string, note?: string) => Promise<unknown>,
  /** The lead of a session of this checkout, and whether nothing runs in the session; else null. */
  factsOf: (sessionID: string) => Promise<{ lead: string; isIdle: boolean } | null>,
) => {
  /** Asked during a run: a message that the end of a run finds waiting would start another turn. */
  const waiting = new Set<string>();
  const show = async (sessionID: string, lead: string): Promise<void> => {
    waiting.delete(sessionID);
    const found = catchUpNow(hookInput(root, lead, false), runningNow);
    await put(sessionID, found?.text ?? NONE, found?.note);
  };
  return {
    command: async (sessionID: string): Promise<void> => {
      const facts = await factsOf(sessionID);
      if (!facts) return;
      // Now, not when it shows: a message during the run would else bring the short one too.
      noteAsked(hookInput(root, facts.lead, false));
      if (facts.isIdle) return show(sessionID, facts.lead);
      waiting.add(sessionID);
    },
    /** After a tool, which a model call follows anyway, and at the end of a run. Never throws. */
    show: async (sessionID: string): Promise<void> => {
      if (!waiting.delete(sessionID)) return;
      try {
        const facts = await factsOf(sessionID);
        if (facts) await show(sessionID, facts.lead);
      } catch {
        // They ask again.
      }
    },
  };
};
