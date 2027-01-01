// `/wk-catch-up` in OpenCode: the person's text on the screen, without a model turn.
import { catchUpNow, noteAsked, settleAsked } from "@workit-dev/core/src/hooks/catch-up-show";
import { runningNow } from "@workit-dev/core/src/catch-up-running";
import type { Line, Part } from "./catch-up-part";
import type { Said } from "./catch-up-said";
import { hookInput } from "./skills";

/** The text of `workit catch-up` could not be read: the ledger is busy, or there is none. */
const NONE = "Workit could not read the catch-up. In a terminal: workit catch-up";

export const createAsked = (
  root: string,
  /** Puts a message on the person's screen; the model reads `note` of it with the next one of theirs. */
  put: (sessionID: string, description: string, note?: string) => Promise<unknown>,
  /** The lead of a session of this checkout, and whether nothing runs in the session; else null. */
  factsOf: (sessionID: string) => Promise<{ lead: string; isIdle: boolean } | null>,
  /** The card in a window; null for a host that has none. */
  part: Part | null,
  /** For an app that draws neither. */
  said: Said,
) => {
  /**
   * Asked during a run: a message that the end of a run finds waiting would start another turn. It
   * stays in here until it is on the screen, so that no short one slips in between.
   */
  const asked = new Map<string, "waits" | "shows">();
  /** What the model has to hear of a card, with the person's next message. */
  const notes = new Map<string, string>();
  /** What waits is the short one, beside a card that came by itself. */
  const shorts = new Map<string, Line>();
  let release = (): void => {};
  const releaseIfDone = (): void => {
    if (asked.size === 0) release();
  };
  /** False when it has to wait, since no window has a card and a run goes on. */
  const show = async (
    sessionID: string,
    lead: string,
    { card, line }: { card: boolean; line: boolean },
  ): Promise<boolean> => {
    const input = hookInput(root, lead, false);
    const found = catchUpNow(input, runningNow);
    // Without a text the short one is still owed, and so it is when this does not arrive.
    const undo = found ? settleAsked(input) : () => {};
    try {
      const drawn = card && part ? found?.card?.() : undefined;
      if (drawn && (await part!.show(sessionID, drawn.card))) {
        notes.set(sessionID, drawn.note);
        return true;
      }
      // While a window was asked a run may have begun: at its end the line would start another turn.
      if (drawn && line && !(await factsOf(sessionID))?.isIdle) {
        undo();
        return false;
      }
      if (line) await put(sessionID, found?.text ?? NONE, found?.note);
      else undo();
      return line;
    } catch (error) {
      undo();
      throw error;
    }
  };
  /** After a tool, which a model call follows anyway, and at the end of a run. Never throws. */
  const showWaiting = async (sessionID: string): Promise<void> => {
    if (asked.get(sessionID) !== "waits") return;
    asked.set(sessionID, "shows");
    try {
      const short = shorts.get(sessionID);
      const facts = short ? null : await factsOf(sessionID);
      if (short) await put(sessionID, short.text, short.note);
      if (facts) await show(sessionID, facts.lead, { card: false, line: true });
    } catch {
      // They ask again, or the short one comes with their next message.
    }
    // Asked once more meanwhile it waits again.
    if (asked.get(sessionID) === "shows") {
      asked.delete(sessionID);
      shorts.delete(sessionID);
    }
    releaseIfDone();
  };
  /** Shown now, or after the next tool when a run goes on. */
  const showWhenIdle = async (sessionID: string, short?: Line): Promise<void> => {
    asked.set(sessionID, "waits");
    if (short) shorts.set(sessionID, short);
    else shorts.delete(sessionID);
    // The run may have ended while a window was asked: no event of it comes any more.
    if ((await factsOf(sessionID))?.isIdle) await showWaiting(sessionID);
  };
  return {
    /** The short one would say in this session what the command is about to. */
    waits: (sessionID: string): boolean => asked.has(sessionID),
    command: async (sessionID: string): Promise<void> => {
      const facts = await factsOf(sessionID);
      if (!facts) return;
      const { lead, isIdle } = facts;
      const input = hookInput(root, lead, false);
      release = noteAsked(input);
      if (await said.isIn(sessionID)) {
        const text = catchUpNow(input, runningNow)?.text;
        const settle = () => (text ? settleAsked(input) : null);
        return said.answer(sessionID, { text: text ?? NONE, settle, release });
      }
      try {
        if (!(await show(sessionID, lead, { card: true, line: isIdle })))
          await showWhenIdle(sessionID);
      } finally {
        releaseIfDone();
      }
    },
    show: showWaiting,
    /** Beside a card, for a terminal on the same session. */
    line: showWhenIdle,
    /** A card came at a look, so the model hears of it later. */
    drawn: (sessionID: string, note: string): void => void notes.set(sessionID, note),
    /** Once: what the model has to hear of a card. */
    note: (sessionID: string): string | undefined => {
      const note = notes.get(sessionID);
      notes.delete(sessionID);
      return note;
    },
    /** The plugin stops, so nothing that waits is shown any more. */
    stop: (): void => {
      asked.clear();
      shorts.clear();
      releaseIfDone();
    },
  };
};
