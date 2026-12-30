// A line for the person alone on OpenCode: a message that starts no turn, marked
// so that Workit takes it out of what the model reads. The marks also stand on
// lines that an older version left in a session.
import type { Context } from "@opencode/plugin/promise/plugin";

/** Marks a line that is for the person alone. */
const LINE = "workitLine";
/** Marks one whose text the model reads beside a message. */
const NOTED = "workitNoted";
/** The host stores a line only with a text, and hands it to the model; `withoutLines` takes it out. */
const LINE_TEXT = "(a line of Workit on the screen of the user, not a message)";
/** Only when no message of anybody came with it: a `/compact` that finds the line waiting starts a turn. */
const ALONE =
  "Workit: the user wrote nothing. A line on their screen started this turn. There is nothing to do: call no tool and answer with one word.";

type RequestMessage = { role?: unknown; content?: unknown; metadata?: Record<string, unknown> };

/**
 * Takes the lines for the person out of a request, so the model never reads
 * them beside a message. `alone`: a turn that such a line alone started; it is
 * returned with words of its own, to stand last.
 */
export const withoutLines = (messages: unknown[] | undefined): RequestMessage | null => {
  if (!messages) return null;
  const all = messages as RequestMessage[];
  const own = (message: RequestMessage) => message.metadata?.[LINE] === true;
  const turn = all.slice(all.findLastIndex(({ role }) => role !== "user") + 1);
  const alone =
    turn.some(own) &&
    turn.every(
      (message) =>
        own(message) || JSON.stringify(message.content).includes("<conversation-checkpoint>"),
    );
  for (let at = all.length - 1; at >= 0; at -= 1)
    if (own(all[at]) && all[at].metadata?.[NOTED] !== true) all.splice(at, 1);
  return alone ? { role: "user", content: [{ type: "text", text: ALONE }] } : null;
};

/** Shows a line when the session is idle: in a run it could cost a turn. `note`: what the model reads of it. */
export const lineFor =
  (ctx: Context) =>
  (sessionID: string, description: string, note?: string): Promise<unknown> =>
    ctx.session.synthetic({
      sessionID,
      text: note ?? LINE_TEXT,
      metadata: { [LINE]: true, ...(note === undefined ? {} : { [NOTED]: true }) },
      description,
      delivery: "steer",
      resume: false,
    });
