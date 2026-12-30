// A long session tidies up at a good moment (docs/specs/smart-breaks.md; the
// moment itself: core/breaks.ts). One timer per idle session, which a new run or
// a message ends; after a restart it is set again from what the host says of the
// session. No hook waits for any of it, and every failure means no break.
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  askLines,
  breakBegins,
  breakDone,
  breakLines,
  breakMode,
  breakPossible,
  breakWorth,
  firstBreak,
  forSettings,
  gaveUp,
  landedSince,
  nextMoment,
  readBreak,
  startedLately,
  stoppedLines,
  WARM_MS,
  writeBreak,
  type BreakFacts,
} from "@workit-dev/core/src/breaks";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";
import type { HookInput, HostWork } from "@workit-dev/core/hooks";

type Tokens = { input: number; output: number; cache: { read: number; write: number } };
type Model = { id: string; providerID: string };
type Stored = {
  id?: string;
  type?: string;
  /** Of a compaction; one that failed stays in the list. */
  status?: string;
  tokens?: Tokens;
  /** Of an answer: the one it came from. */
  model?: Model;
  time?: { created?: number; completed?: number };
  content?: unknown;
};
type Session = {
  id: string;
  parentID?: string;
  /** Absent while the session runs on the default one (2.6.7). */
  model?: Model;
  running?: boolean;
  outcome?: string;
  idle?: number;
  undoStaged?: string;
};

const sizeOf = ({ input, output, cache }: Tokens): number =>
  input + output + cache.read + cache.write;

/** No moment is further away; a clock that was put back asks for days, and more than 24 of them fire at once. */
const LOOK_MAX_MS = 5 * 60_000;
/** Nor does a look follow another at once. */
const LOOK_MIN_MS = 1_000;
/** Sessions looked at after a restart. */
const RECENT = 20;
const isAnswer = ({ type, tokens }: Stored): boolean =>
  // A compaction that failed has tokens too.
  type === "assistant" && tokens !== undefined;

/** When a stored message shows that the person was there (epoch ms), else 0. */
const byPerson = ({ type, time, content }: Stored): number => {
  if (type === "user" || type === "shell") return time?.created ?? 0;
  const answered =
    Array.isArray(content) &&
    (content as { name?: unknown; state?: { status?: unknown } }[]).some(
      ({ name, state }) => name === "question" && state?.status === "completed",
    );
  return answered ? (time?.completed ?? time?.created ?? 0) : 0;
};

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

export const createBreaks = (
  ctx: Context,
  root: string,
  /** The session, when it is one of this checkout; else null. */
  sessionOf: (sessionID: string) => Promise<Session | null>,
  work: (sessionID: string) => Promise<HostWork>,
) => {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last request of each session: most sessions are small, and need no look at all. */
  const sizes = new Map<string, number>();
  /** When the person answered a question or ran a `!` line here; the messages say the rest. */
  const here = new Map<string, number>();
  /** Counts what makes a look at a session old: a message, a run. */
  const turns = new Map<string, number>();
  const going = new Map<string, { at: number; before: number; piece: string | null }>();
  /** Lines that wait until the session is idle: in a run they could cost a turn. */
  const lines = new Map<string, string[]>();
  const inputOf = (id: string): HookInput => ({
    host: "opencode",
    cwd: root,
    session: { id, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  });
  const show = (sessionID: string, description: string, note?: string) =>
    ctx.session.synthetic({
      sessionID,
      text: note ?? LINE_TEXT,
      metadata: { [LINE]: true, ...(note === undefined ? {} : { [NOTED]: true }) },
      description,
      delivery: "steer",
      resume: false,
    });
  /** In their order: OpenCode Desktop shows only the first line of a message. */
  const showAll = async (sessionID: string, own: readonly string[]): Promise<void> => {
    for (const line of own) await show(sessionID, line);
  };
  /** It is no longer idle, or the person writes: they go first. */
  const drop = (sessionID: string): void => {
    turns.set(sessionID, (turns.get(sessionID) ?? 0) + 1);
    clearTimeout(timers.get(sessionID));
    timers.delete(sessionID);
  };

  const factsOf = async (session: Session): Promise<{ facts: BreakFacts; last: string } | null> => {
    const [{ data: models }, context] = await Promise.all([
      ctx.model.list(),
      ctx.session.context({ sessionID: session.id }),
    ]);
    const messages = context as readonly Stored[];
    const { idle } = session;
    const model = session.model ?? messages.findLast(isAnswer)?.model;
    const limit = models.find(
      ({ id, providerID }) => id === model?.id && providerID === model.providerID,
    )?.limit;
    const from = messages.findLastIndex(
      ({ type, status }) => type === "compaction" && (status ?? "completed") === "completed",
    );
    const answers = messages.slice(from + 1).filter(isAnswer);
    const tokens = answers.length ? sizeOf(answers.at(-1)!.tokens!) : 0;
    if (!limit || idle === undefined || !breakWorth(tokens, limit.context)) return null;
    const { piece, checks } = landedSince(
      inputOf(session.id),
      from < 0 ? 0 : (messages[from].time?.created ?? 0),
    );
    const { helpers, shells } = await work(session.id);
    return {
      last: messages[from]?.id ?? "",
      facts: {
        tokens,
        window: limit.context,
        idle,
        answered: answers.at(-1)!.time?.created ?? 0,
        typed: Math.max(here.get(session.id) ?? 0, ...messages.map(byPerson)) || null,
        runs: checks || shells.length > 0 || helpers.some(({ state }) => state === "running"),
        piece,
        since: from < 0 ? null : { requests: answers.length, first: sizeOf(answers[0].tokens!) },
      },
    };
  };

  const look = async (sessionID: string): Promise<void> => {
    const turn = turns.get(sessionID);
    const mode = breakMode(root);
    // Also with `off`: that is a change of the setting.
    const kept = readBreak(inputOf(sessionID));
    if (forSettings(kept) !== kept) writeBreak(inputOf(sessionID), forSettings(kept));
    const session = mode === "off" ? null : await sessionOf(sessionID);
    if (!session || session.parentID !== undefined || session.undoStaged) return;
    // An interrupted or failed run is the person's to look at.
    if (session.running !== false || session.outcome !== "succeeded") return;
    const read = await factsOf(session);
    if (!read || turns.get(sessionID) !== turn) return;
    const { facts, last } = read;
    const input = inputOf(sessionID);
    const state = readBreak(input);
    const now = Date.now();
    if (mode === "auto" && gaveUp(state)) {
      if (!state.told && writeBreak(input, { ...state, told: true }))
        await showAll(sessionID, stoppedLines(configuredLocale()));
      return;
    }
    const moment = nextMoment(facts, state, now);
    if (!moment) return;
    if (moment.at > now) return arm(sessionID, moment.at - now);
    if (mode === "ask") {
      // Once per piece that landed, and once between two compactions without one.
      const said = `${last} ${facts.piece ?? ""}`;
      if (readBreak(input).said === said || !writeBreak(input, { ...state, said })) return;
      await showAll(sessionID, askLines(facts.tokens, configuredLocale()));
      return;
    }
    // Written first: a crash from here on brings no second break at this moment.
    // Read again: another instance of this plugin may have looked at the same time.
    const latest = readBreak(input);
    if (latest.idle === facts.idle || startedLately(latest, now)) return;
    if (!writeBreak(input, breakBegins(facts, state, now))) return;
    going.set(sessionID, { at: now, before: facts.tokens, piece: facts.piece });
    // `queue`: a message that comes at this very moment still goes first.
    await ctx.session.compact({ sessionID, delivery: "queue" });
  };
  const safely = (sessionID: string): void => {
    look(sessionID).catch(() => going.delete(sessionID));
  };
  const arm = (sessionID: string, wait: number): void => {
    clearTimeout(timers.get(sessionID));
    const ms = Math.min(LOOK_MAX_MS, Math.max(LOOK_MIN_MS, wait));
    const timer = setTimeout(() => {
      timers.delete(sessionID);
      safely(sessionID);
    }, ms);
    timer.unref();
    timers.set(sessionID, timer);
  };

  return {
    /** A line for the person alone, when the session is idle; `note`: what the model reads of it. */
    show,
    /**
     * Compact now, before the next request, for a reason that cannot wait for a
     * good moment (model-next.ts). False when one started or failed lately.
     */
    early: (sessionID: string, tokens: number): boolean => {
      const input = inputOf(sessionID);
      const state = forSettings(readBreak(input));
      const now = Date.now();
      if (gaveUp(state) || startedLately(state, now)) return false;
      if (!writeBreak(input, breakBegins({ idle: now, tokens, since: null }, state, now)))
        return false;
      ctx.session.compact({ sessionID, delivery: "steer" }).catch(() => {});
      return true;
    },
    /** The person writes. */
    typed: drop,
    /** The person answered a question or ran a `!` line: no message says so. */
    present: (sessionID: string): void => {
      here.set(sessionID, Date.now());
      drop(sessionID);
    },
    onEvent: ({ type, data }: { type: string; data?: unknown }): void => {
      const { sessionID, tokens } = (data ?? {}) as { sessionID?: string; tokens?: Tokens };
      if (typeof sessionID !== "string") return;
      if (type === "session.step.ended" && tokens) sizes.set(sessionID, sizeOf(tokens));
      else if (type === "session.execution.started") drop(sessionID);
      else if (type === "session.compaction.failed") going.delete(sessionID);
      else if (type === "session.compaction.ended") {
        sizes.delete(sessionID);
        const state = readBreak(inputOf(sessionID));
        if (state.fails) writeBreak(inputOf(sessionID), breakDone(state));
        const own = going.get(sessionID);
        going.delete(sessionID);
        if (own)
          lines.set(
            sessionID,
            breakLines(
              { ...own, summary: tokens?.output ?? 0, first: firstBreak() },
              configuredLocale(),
            ),
          );
      } else if (type === "session.execution.succeeded") {
        const own = lines.get(sessionID);
        lines.delete(sessionID);
        if (own) showAll(sessionID, own).catch(() => {});
        if (breakPossible(sizes.get(sessionID) ?? 0)) safely(sessionID);
      }
    },
    /** After a restart: the sessions whose last run may still have a moment. */
    resume: async (): Promise<void> => {
      try {
        const { data } = await ctx.session.list({ directory: root, limit: RECENT });
        for (const { id, parentID, time } of data)
          if (parentID === undefined && Date.now() - (time.idle ?? 0) < WARM_MS) safely(String(id));
      } catch {
        // No break until the next run ends.
      }
    },
    stop: (): void => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
};
