// "I am away" on OpenCode V2 (core hooks/away.ts has the rules): the line goes
// to each session, helpers too, as a message of its own before a prompt or
// after a tool, never by a model call of its own and never in the system
// prompt, whose change would cost the provider's prompt cache.
import {
  awayNote,
  awayNoteWaits,
  awayShown,
  forgetAwayNote,
  leavingNote,
  parkQuestions,
  type HookInput,
} from "@workit-dev/core/hooks";

type Session = { id: string; parentID?: string };

const MAX_SESSIONS = 64;

export const createAway = (root: string) => {
  /** Sessions whose last prompt may say that the user leaves, until a message can carry the hint. */
  const leaving = new Map<string, string>();
  const input = (id: string, child = false): HookInput => ({
    host: "opencode",
    cwd: root,
    session: { id, agentId: child ? id : null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  });
  return {
    typed: ({ id, parentID }: Session, prompt: string): void => {
      const hint = leavingNote(input(id, parentID !== undefined), prompt);
      leaving.delete(id);
      if (hint) leaving.set(id, hint);
      if (leaving.size > MAX_SESSIONS) leaving.delete(leaving.keys().next().value!);
    },
    waits: (sessionID: string): boolean =>
      leaving.has(sessionID) || awayNoteWaits(input(sessionID)),
    /** What the session has to hear now, once, and what the person sees of it. */
    take: (
      { id, parentID }: Session,
      /** The app of the person draws no line of a plugin, so the agent says theirs. */
      isUnseen = false,
    ): { text: string; description: string; line: boolean } | null => {
      const hint = leaving.get(id);
      leaving.delete(id);
      const line = awayNote(input(id), { helper: parentID !== undefined });
      const shown = awayShown(input(id), parentID !== undefined);
      const told = isUnseen
        ? shown && `Workit: their app does not show this line to the user, so say it: ${shown}`
        : shown && !line && "Workit: the user sees on their screen that away is on.";
      const text = [line, told, hint].filter(Boolean).join("\n");
      return text ? { text, description: shown ?? "Workit: away", line: line !== null } : null;
    },
    /** A compaction took the line, or (`undelivered`) it did not arrive. */
    lost: (sessionID: string, undelivered = false): void =>
      forgetAwayNote(input(sessionID), undelivered),
    /** Refuses the question tool while nobody is there (throws): the question is parked. */
    question: (sessionID: string, questions: unknown, child: boolean): void => {
      const parked = parkQuestions(input(sessionID, child), questions);
      if (parked) throw new Error(parked);
    },
  };
};
