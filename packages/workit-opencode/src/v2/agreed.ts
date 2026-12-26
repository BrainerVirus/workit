// When a message of the person reaches the agent: one with a card of **Agree**, or with a quote. The host puts each
// message into the session's inbox first, where a queued one waits for the end of
// a run and can still be taken out: only `session.inbox.delivered` says that it
// was sent. One whose arrival was never told settles nothing.

type Stored = { id: string; metadata?: unknown; text?: unknown };
export type Arrived = { messageID: string; metadata?: unknown; text: string };
type InboxEvent = {
  sessionID: string;
  inboxID: string;
  item?: { type: string; payload: { metadata?: unknown; text?: unknown } };
};

const MOST = 256;

/** What of a message is kept while it waits: nothing of one without cards and without a quote. */
const looked = ({
  metadata,
  text,
}: {
  metadata?: unknown;
  text?: unknown;
}): Omit<Arrived, "messageID"> | null => {
  const own = typeof text === "string" && /^ {0,3}>/mu.test(text) ? text : "";
  return metadata || own ? { metadata, text: own } : null;
};

export const createAgreedWatch = (
  /** The messages of a session, for one that was queued before this plugin started. */
  messagesOf: (sessionID: string) => Promise<readonly Stored[]>,
  settle: (sessionID: string, message: Arrived) => Promise<void>,
) => {
  /** What waits: a message of the person with something to look at, null for anything else. */
  const inbox = new Map<string, Omit<Arrived, "messageID"> | null>();
  return {
    /** An event of the host's stream. Never throws. */
    onEvent: async ({ type, data }: { type: string; data?: unknown }): Promise<void> => {
      if (!type.startsWith("session.inbox.")) return;
      const { sessionID, inboxID, item } = data as InboxEvent;
      if (type === "session.inbox.enqueued") {
        inbox.set(inboxID, item?.type === "user" ? looked(item.payload) : null);
        if (inbox.size > MOST) inbox.delete(inbox.keys().next().value!);
        return;
      }
      const isKnown = inbox.has(inboxID);
      const waited = inbox.get(inboxID);
      if (type === "session.inbox.cancelled") inbox.delete(inboxID);
      if (type !== "session.inbox.delivered") return;
      inbox.delete(inboxID);
      try {
        const message = isKnown
          ? waited
          : looked((await messagesOf(sessionID)).find(({ id }) => id === inboxID) ?? {});
        if (message) await settle(sessionID, { messageID: inboxID, ...message });
      } catch {
        // The agent still reads the card, and may settle it.
      }
    },
  };
};
