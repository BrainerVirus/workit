// The catch-up in the window of OpenCode Desktop (gui-workit/catch-up.js, docs/specs/catch-up.md).
// Nobody can tell whether a window shows the session and has the part enabled, so each one is offered
// and counts as shown only once a window took it. Nothing runs between two of them.
import { randomUUID } from "node:crypto";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { CatchUpCard } from "@workit-dev/core/src/catch-up-card";
import { CATCH_UP_RPC } from "../catch-up-rpc";

/** So long a window may take to ask for it, its code loaded for the first time; then the line comes. */
const WAIT_MS = 400;

type Offer = { session: string; card: object; hasTerminal: boolean };

export const createPart = async (
  ctx: Context,
  /** A window has the card of this session, and a terminal shows the session too. */
  onTerminal: (sessionID: string) => void,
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
        const { session, card, hasTerminal, taken } = offer;
        shown.set(session, { id, session, card, hasTerminal });
        taken(true);
        if (hasTerminal) onTerminal(session);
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
        onTerminal(at.session);
      }
      return {};
    },
  });
  return {
    /** Whether a window shows it now. */
    show: (session: string, card: CatchUpCard, isOpen: boolean): Promise<boolean> =>
      new Promise((resolve) => {
        const id = randomUUID();
        const taken = (is: boolean): void => {
          clearTimeout(timer);
          offers.delete(id);
          resolve(is);
        };
        const timer = setTimeout(() => taken(false), WAIT_MS);
        offers.set(id, { session, card: { ...card, id, isOpen }, hasTerminal: false, taken });
        events.emit("changed", { session, id }).catch(() => taken(false));
      }),
    /** The person wrote in this session: it is read, or they go on without it. */
    typed: (session: string): void => {
      if (shown.delete(session)) void events.emit("changed", { session }).catch(() => {});
    },
    stop: (): void => {
      for (const { taken } of offers.values()) taken(false);
    },
  };
};

export type Part = Pick<Awaited<ReturnType<typeof createPart>>, "show">;
