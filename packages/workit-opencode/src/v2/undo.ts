// Which messages the person took back for good. OpenCode stages an undo first
// (`session.revert.staged`), and a redo clears it: then nothing happened. The next
// prompt commits a staged one; the terminal app commits it before it sends that
// prompt, whose hook then sees no undo any more. So the messages are looked up
// while they are only staged, and told once, whoever sees the end first.

type Message = { id: string; time?: { created?: number } };

/** `since`: when the first of them was written (epoch ms); null when the host cannot tell. */
export type Undone = { ids: readonly string[]; since: number | null };

type RevertEvent =
  | { type: "session.revert.staged"; data: { sessionID: string; revert: { messageID: string } } }
  | { type: "session.revert.cleared" | "session.revert.committed"; data: { sessionID: string } };

const MAX_SESSIONS = 64;

export const createUndoWatch = (
  /** The messages of a session; those of a staged undo are still among them. */
  messagesOf: (sessionID: string) => Promise<readonly Message[]>,
  /** These messages are gone. Told once for each undo, and never of one that a redo took back. */
  tell: (sessionID: string, undone: Undone) => Promise<void> | void,
) => {
  const staged = new Map<string, { messageID: string; found: Promise<Undone> }>();
  /** Sessions whose undo was told at the prompt that commits it: that commit is no news. */
  const told = new Set<string>();
  const telling = new Map<string, Promise<void>>();

  const find = async (sessionID: string, messageID: string): Promise<Undone> => {
    const messages = await messagesOf(sessionID).catch((): Message[] => []);
    const at = messages.findIndex(({ id }) => id === messageID);
    return at < 0
      ? { ids: [messageID], since: null }
      : {
          ids: messages.slice(at).map(({ id }) => id),
          since: messages[at].time?.created ?? null,
        };
  };
  const say = (sessionID: string, undone: Promise<Undone>): Promise<void> => {
    const done = undone
      .then((what) => tell(sessionID, what))
      .catch(() => {})
      .finally(() => {
        if (telling.get(sessionID) === done) telling.delete(sessionID);
      });
    telling.set(sessionID, done);
    return done;
  };

  return {
    /** An event of the host's stream. Never throws. */
    onEvent: (event: { type: string; data?: unknown }): void => {
      if (!event.type.startsWith("session.revert.")) return;
      const { type, data } = event as RevertEvent;
      const { sessionID } = data;
      const before = staged.get(sessionID);
      staged.delete(sessionID);
      if (type === "session.revert.staged") {
        const { messageID } = data.revert;
        told.delete(sessionID);
        staged.set(sessionID, { messageID, found: find(sessionID, messageID) });
        if (staged.size > MAX_SESSIONS) staged.delete(staged.keys().next().value!);
      } else if (type === "session.revert.committed" && !told.delete(sessionID))
        // Staged before this plugin started: nobody can tell what it took.
        void say(sessionID, before?.found ?? Promise.resolve({ ids: [], since: null }));
    },
    /**
     * Before a prompt is noted: `messageID` is where the undo starts that it will
     * commit, if the session shows one. Resolves when all is told. Never throws.
     */
    onPrompt: async (sessionID: string, messageID?: string): Promise<void> => {
      await telling.get(sessionID);
      const before = staged.get(sessionID);
      if (!messageID && !before) return;
      staged.delete(sessionID);
      // Before any wait: the event of the commit may come in between.
      told.add(sessionID);
      if (told.size > MAX_SESSIONS) told.delete(told.values().next().value!);
      if (messageID) return say(sessionID, find(sessionID, messageID));
      // Committed, or cleared, and the event is still on its way: a cleared one is listed.
      const messages = await messagesOf(sessionID).catch((): Message[] => []);
      if (messages.some(({ id }) => id === before!.messageID)) told.delete(sessionID);
      else await say(sessionID, before!.found);
    },
  };
};
