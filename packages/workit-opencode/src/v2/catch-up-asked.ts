// `/workit-catch-up` in OpenCode: the person's text on the screen, without a model turn.
import { catchUpNow, noteAsked, settleAsked } from "@workit-dev/core/src/hooks/catch-up-show";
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
  /**
   * Asked during a run: a message that the end of a run finds waiting would start another turn. It
   * stays in here until it is on the screen, so that no short one slips in between.
   */
  const asked = new Map<string, "waits" | "shows">();
  let release = (): void => {};
  const releaseIfDone = (): void => {
    if (asked.size === 0) release();
  };
  const show = async (sessionID: string, lead: string): Promise<void> => {
    const input = hookInput(root, lead, false);
    const found = catchUpNow(input, runningNow);
    // Without a text the short one is still owed, and so it is when this does not arrive.
    const undo = found ? settleAsked(input) : () => {};
    try {
      await put(sessionID, found?.text ?? NONE, found?.note);
    } catch (error) {
      undo();
      throw error;
    }
  };
  return {
    /** The short one would say in this session what the command is about to. */
    waits: (sessionID: string): boolean => asked.has(sessionID),
    command: async (sessionID: string): Promise<void> => {
      const facts = await factsOf(sessionID);
      if (!facts) return;
      release = noteAsked(hookInput(root, facts.lead, false));
      if (!facts.isIdle) return void asked.set(sessionID, "waits");
      try {
        await show(sessionID, facts.lead);
      } finally {
        releaseIfDone();
      }
    },
    /** After a tool, which a model call follows anyway, and at the end of a run. Never throws. */
    show: async (sessionID: string): Promise<void> => {
      if (asked.get(sessionID) !== "waits") return;
      asked.set(sessionID, "shows");
      try {
        const facts = await factsOf(sessionID);
        if (facts) await show(sessionID, facts.lead);
      } catch {
        // They ask again, or the short one comes with their next message.
      }
      // Asked once more meanwhile it waits again.
      if (asked.get(sessionID) === "shows") asked.delete(sessionID);
      releaseIfDone();
    },
    /** The plugin stops, so nothing that waits is shown any more. */
    stop: (): void => {
      asked.clear();
      releaseIfDone();
    },
  };
};
