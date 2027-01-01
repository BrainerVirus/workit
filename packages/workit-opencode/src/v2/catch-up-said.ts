// The catch-up in a T3 Code thread (docs/specs/catch-up.md). T3 Code draws of an OpenCode session what the
// agent writes, and no message of a plugin. So the agent says it, and it counts as told only
// once its answer has it.
import type { Context } from "@opencode/plugin/promise/plugin";
import { toSay } from "@workit-dev/core/src/hooks/catch-up-show";
import { textsSince } from "./stop";

/** T3 Code names each prompt that it sends (`turnPromptId` and `steerPromptId` in its source); OpenCode's own apps have ids of another form. */
const isOfT3 = (messageID: unknown): boolean => String(messageID).startsWith("msg_t3_");
/** The rule that T3 Code writes into each session it makes, for one in which nobody asked anything yet. */
const T3_RULE = "t3-code-*";

type Saying = {
  text: string;
  at: number;
  /** It counts as told; what takes that back, null when something else told it meanwhile. */
  settle: () => (() => void) | null;
  /** Until then nobody else tells it. */
  release: () => void;
};

const bare = (text: string): string => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");
/** Whether each line is there, however the agent set it. */
const isSaid = (text: string, spoken: string): boolean => {
  const all = bare(spoken);
  return text.split("\n").every((line) => all.includes(bare(line)));
};

export const createSaid = (ctx: Context) => {
  /** Whether the last who asked in a session was T3 Code, as far as this server heard. */
  const sessions = new Map<string, boolean>();
  const saying = new Map<string, Saying>();
  const messagesOf = async (sessionID: string) => await ctx.session.context({ sessionID });
  const drop = (sessionID: string): void => {
    saying.get(sessionID)?.release();
    saying.delete(sessionID);
  };
  return {
    prompted: (sessionID: string, messageID: string): void =>
      void sessions.set(sessionID, isOfT3(messageID)),
    /** A window of OpenCode Desktop shows the session. */
    looked: (sessionID: string): void => void sessions.set(sessionID, false),
    /** Whether T3 Code sent the last prompt that this server got in the session. */
    isLast: (sessionID: string): boolean => sessions.get(sessionID) === true,
    /** The same for a command, which has no id: of a session that this server has not heard of yet its history says it. */
    isIn: async (sessionID: string): Promise<boolean> => {
      const known = sessions.get(sessionID);
      if (known !== undefined) return known;
      const last = (await messagesOf(sessionID)).findLast(({ type }) => type === "user");
      if (last) return isOfT3(last.id);
      const { permissions } = await ctx.session.get({ sessionID });
      return permissions?.some(({ action }) => action === T3_RULE) ?? false;
    },
    /** It is on its way, so no second one comes. */
    waits: (sessionID: string): boolean => saying.has(sessionID),
    /** What the agent has to hear so that it says `text`. */
    ask: (sessionID: string, one: Omit<Saying, "at">): string => {
      saying.set(sessionID, { ...one, at: Date.now() });
      return toSay(one.text);
    },
    /** The person gave the command for it, so this starts a turn: nothing else would be drawn. */
    answer: async (sessionID: string, one: Omit<Saying, "at">): Promise<void> => {
      saying.set(sessionID, { ...one, at: Date.now() });
      try {
        await ctx.session.synthetic({
          sessionID,
          text: toSay(one.text, true),
          delivery: "steer",
          resume: true,
        });
      } catch (error) {
        drop(sessionID);
        throw error;
      }
    },
    /** A run is over: what the agent said is told, the rest is still owed. Never throws. */
    ended: async (sessionID: string): Promise<void> => {
      const one = saying.get(sessionID);
      if (!one) return;
      const spoken = await messagesOf(sessionID).then(
        (messages) => textsSince(messages, one.at).join("\n"),
        () => "",
      );
      if (saying.get(sessionID) !== one) return;
      drop(sessionID);
      const undo = one.settle();
      if (!isSaid(one.text, spoken)) undo?.();
    },
    /** The plugin stops: what nobody said is still owed. */
    stop: (): void => {
      for (const sessionID of saying.keys()) drop(sessionID);
    },
  };
};

export type Said = ReturnType<typeof createSaid>;
