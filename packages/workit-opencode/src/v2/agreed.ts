// When a message with a card of **Agree** reaches the agent. The host puts each
// message into the session's inbox first, where a queued one waits for the end of
// a run and can still be taken out: only `session.inbox.delivered` says that it
// was sent. One whose arrival was never told settles nothing.

type Stored = { id: string; metadata?: unknown };
type InboxEvent = {
  sessionID: string;
  inboxID: string;
  item?: { type: string; payload: { metadata?: unknown } };
};

const MOST = 256;

export const createAgreedWatch = (
  /** The messages of a session, for one that was queued before this plugin started. */
  messagesOf: (sessionID: string) => Promise<readonly Stored[]>,
  settle: (sessionID: string, message: { messageID: string; metadata: unknown }) => Promise<void>,
) => {
  /** What waits: the metadata of a message of the person, null for anything else. */
  const inbox = new Map<string, unknown>();
  return {
    /** An event of the host's stream. Never throws. */
    onEvent: async ({ type, data }: { type: string; data?: unknown }): Promise<void> => {
      if (!type.startsWith("session.inbox.")) return;
      const { sessionID, inboxID, item } = data as InboxEvent;
      if (type === "session.inbox.enqueued") {
        inbox.set(inboxID, item?.type === "user" ? (item.payload.metadata ?? null) : null);
        if (inbox.size > MOST) inbox.delete(inbox.keys().next().value!);
        return;
      }
      const isKnown = inbox.has(inboxID);
      const waited = inbox.get(inboxID);
      if (type === "session.inbox.cancelled") inbox.delete(inboxID);
      if (type !== "session.inbox.delivered") return;
      inbox.delete(inboxID);
      try {
        const metadata = isKnown
          ? waited
          : (await messagesOf(sessionID)).find(({ id }) => id === inboxID)?.metadata;
        if (metadata) await settle(sessionID, { messageID: inboxID, metadata });
      } catch {
        // The agent still reads the card, and may settle it.
      }
    },
  };
};
