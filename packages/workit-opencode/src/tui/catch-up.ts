// The terminal app has no card for the catch-up: a session that it shows gets the line in the
// conversation, also when a window of OpenCode Desktop on the same session draws the card.
import { CATCH_UP_RPC } from "../catch-up-rpc";

export interface CatchUpContext {
  readonly client: {
    rpc(definition: typeof CATCH_UP_RPC): {
      line(input: { id: string }, options?: object): Promise<unknown>;
    };
  };
  readonly data: {
    listen(
      fn: (event: { details: { type: string; data?: unknown; location?: unknown } }) => void,
    ): () => void;
  };
  readonly ui: { readonly router: { current(): { readonly sessionID?: string } } };
}

/** Returns what stops it. */
export const watchCatchUps = (context: CatchUpContext): (() => void) => {
  const rpc = context.client.rpc(CATCH_UP_RPC);
  return context.data.listen(({ details: { type, data, location } }) => {
    if (type !== `rpc.${CATCH_UP_RPC.id}.changed`) return;
    const { session, id } = data as { session: string; id?: string };
    if (id && context.ui.router.current().sessionID === session)
      void rpc.line({ id }, { location }).catch(() => {});
  });
};
