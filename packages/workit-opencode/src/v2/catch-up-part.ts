// The catch-up in the window of OpenCode Desktop (gui-workit/catch-up.js, docs/specs/catch-up.md).
// Nobody can tell whether a window shows the session and has the part enabled, so each one is offered
// and counts as shown only once a window took it. Nothing runs between two of them.
import { randomUUID } from "node:crypto";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { CatchUpCard } from "@workit-dev/core/src/catch-up-card";
import { CATCH_UP_RPC } from "../catch-up-rpc";

/** So long a window may take to ask for it, its code loaded for the first time; then the line comes. */
const WAIT_MS = 400;
/** No message waits for one that comes at a look, so a window that has just started on a busy machine has this long. */
export const LOOK_MS = 30_000;

/** What a terminal gets of a card that came by itself. */
export type Line = { text: string; note: string };
type Offer = { session: string; card: object; line?: Line; hasTerminal: boolean };

export const createPart = async (
  ctx: Context,
  /** A window has the card of this session, and a terminal shows the session too. */
  onTerminal: (sessionID: string, line?: Line) => void,
  /** The person is back at a window that shows this session: offers what they are owed. */
  onBack: (sessionID: string) => Promise<void>,
) => {
  /** Offered, and nobody took it yet. */
  const offers = new Map<string, Offer & { taken: (is: boolean) => void }>();
  /** What stands in a window, by session. */
  const shown = new Map<string, Offer & { id: string }>();
  const standing = (id: string) => [...shown.values()].find((each) => each.id === id);
  const { events } = await ctx.rpc.register(CATCH_UP_RPC, {
    take: async (input) => {
      const { id } = input as { id: string };
      const offer = offers.get(id);
      if (offer) {
        const { session, card, line, hasTerminal, taken } = offer;
        shown.set(session, { id, session, card, line, hasTerminal });
        taken(true);
        if (hasTerminal) onTerminal(session, line);
      }
      // A second window on the session shows it too.
      return { ...standing(id)?.card };
    },
    line: async (input) => {
      const { id } = input as { id: string };
      const offer = offers.get(id);
      const at = standing(id);
      if (offer) offer.hasTerminal = true;
      else if (at && !at.hasTerminal) {
        at.hasTerminal = true;
        onTerminal(at.session, at.line);
      }
      return {};
    },
    back: async (input) => {
      const { session } = input as { session: string };
      await onBack(session);
      const offer = [...offers].find(([, each]) => each.session === session);
      const id = offer?.[0] ?? shown.get(session)?.id;
      return id ? { id } : {};
    },
    close: async (input) => {
      const at = standing((input as { id: string }).id);
      if (at) remove(at.session);
      return {};
    },
  });
  const remove = (session: string): void => {
    if (shown.delete(session)) void events.emit("changed", { session }).catch(() => {});
  };
  /** Another card or a message takes the place of what no window took yet. */
  const withdraw = (session: string): void => {
    for (const offer of offers.values()) if (offer.session === session) offer.taken(false);
  };
  return {
    /** Whether a window shows it now. Without `line` a terminal gets all of it, as after the command. */
    show: (session: string, card: CatchUpCard, line?: Line, waitMs = WAIT_MS): Promise<boolean> =>
      new Promise((resolve) => {
        withdraw(session);
        const id = randomUUID();
        const taken = (is: boolean): void => {
          clearTimeout(timer);
          offers.delete(id);
          resolve(is);
        };
        const timer = setTimeout(() => taken(false), waitMs);
        offers.set(id, { session, card: { ...card, id }, line, hasTerminal: false, taken });
        events.emit("changed", { session, id }).catch(() => taken(false));
      }),
    /** The person wrote in this session: it is read, or they go on without it. What no window took yet comes with their message. */
    typed: (session: string): void => {
      withdraw(session);
      remove(session);
    },
    stop: (): void => {
      for (const { taken } of offers.values()) taken(false);
    },
  };
};

export type Part = Pick<Awaited<ReturnType<typeof createPart>>, "show">;
