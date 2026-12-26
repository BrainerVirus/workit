// Stop control on OpenCode V2: when a main session's run succeeds
// (`session.execution.succeeded`; the host does not publish the deprecated
// `session.idle`) with a provable unmet obligation (core stopDecision), one
// synthetic message names it and resumes the session (`ctx.session.synthetic` with `resume: true`,
// @opencode/client 2.0.18). OpenCode has no stop hook and no loop guard: the
// run that continuation starts always ends freely, which the session marker
// remembers for every plugin instance. Child sessions, other checkouts, a run
// that did not succeed (interrupted, failed) and every failure leave the
// session idle. So does a lead whose own subagent still runs: it has not
// stopped for good, and that subagent's result wakes it to be judged then.
// What each finished run's answers ask of the person is kept first, held or not.
import {
  OPENCODE_DESCRIPTOR,
  recordRunAsks,
  stopDecision,
  type Answer,
  type HookInput,
} from "@workit-dev/core/hooks";
import { readAway } from "@workit-dev/core/src/catch-up-away";
import {
  readSessionMarker,
  sessionMarkerFile,
  takeRunEnd,
} from "@workit-dev/core/src/hooks/session-marker";
import { sameWorkspace } from "../shared/session";

type IdleSession = {
  id: string;
  parentID?: string;
  directory: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  /** A later run is already in progress. */
  running?: boolean;
  /** When the last run began. */
  busy?: number;
};

export type StopPort = {
  getSession: (sessionID: string) => Promise<IdleSession | null>;
  /** Whether a direct child of the session is running now, asked of the host. */
  childRuns: (sessionID: string) => Promise<boolean>;
  /** The session's messages, oldest first (`ctx.session.context`). */
  messages: (sessionID: string) => Promise<readonly unknown[]>;
  /** Queue a synthetic message that resumes the session. */
  resume: (sessionID: string, text: string) => Promise<unknown>;
};

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

type RunTime = { created?: number; updated?: number; busy?: number; idle?: number };

/** Whether a run is in progress; undefined when the host does not say. */
export const runInProgress = ({ busy, idle }: RunTime): boolean | undefined =>
  // While a run lasts, `idle` still holds the previous run's end.
  busy === undefined ? undefined : idle === undefined || idle < busy;

/** A run with no sign of life this long died with its server: nothing will end it. */
export const SILENT_MS = 3 * 3_600_000;
/** A child created this recently was launched and has yet to start. */
const LAUNCH_MS = 60_000;

/** Whether a child session still works for its lead. */
export const childStillRuns = (time: RunTime, now: number): boolean => {
  const running = runInProgress(time);
  if (running === undefined) return now - (time.created ?? 0) < LAUNCH_MS;
  return running && now - Math.max(time.busy ?? 0, time.updated ?? 0) < SILENT_MS;
};

const RUN_ENDS = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

/** The place of a run end in its session's durable event log, else its time. */
const orderOf = (event: { created?: unknown; durable?: unknown }): number => {
  const { seq } = record(event.durable);
  if (typeof seq === "number") return seq;
  return typeof event.created === "number" ? event.created : Date.now();
};

type HostEvent = { type: string; data?: unknown; created?: unknown; durable?: unknown };

const textsOf = (message: unknown): string[] => {
  const { content } = record(message);
  return (Array.isArray(content) ? content : [])
    .map(record)
    .flatMap(({ type, text }) => (type === "text" && typeof text === "string" ? [text] : []));
};

/** So many of the newest messages with text are looked at for what the person quoted. */
const QUOTED_FROM = 40;

/** What the agent wrote, newest first. */
export const newestAnswers = (messages: readonly unknown[]): string[] =>
  messages
    .filter((message) => record(message).type === "assistant")
    .toReversed()
    .flatMap((message) => textsOf(message).join("\n") || [])
    .slice(0, QUOTED_FROM);

/** The text of the last assistant message, or null. */
export const lastAssistantText = (messages: readonly unknown[]): string | null => {
  const last = messages.findLast((message) => record(message).type === "assistant");
  return textsOf(last).join("\n") || null;
};

/** How a message ends that is whole; the host may also say nothing. */
const WHOLE: ReadonlySet<unknown> = new Set([undefined, null, "stop", "tool-calls"]);

/**
 * What OpenCode itself says after an answer that the token limit cut (2.6.7). It
 * writes it straight into the session, so it has no description and no metadata,
 * which `ctx.session.synthetic` can set. A plugin may leave them out too, so the
 * words count as well.
 */
const isLimitNotice = (message: unknown): boolean => {
  const { type, text, description, metadata } = record(message);
  return (
    type === "synthetic" &&
    description === undefined &&
    metadata === undefined &&
    /output token limit/i.test(String(text))
  );
};

/**
 * What the agent wrote in the run that began at `busy`, oldest first, and when
 * it was done with each. A run goes on after an answer when a background result
 * or a message comes in, so its last answer is not its only one. Only the last
 * message when the host does not say when the run began. One that the token limit
 * cut goes on in the next message, unless somebody but the host wrote in between.
 */
const answersOf = (messages: readonly unknown[], busy = Number.POSITIVE_INFINITY): Answer[] => {
  const spoken = messages.filter((message) =>
    ["assistant", "user", "synthetic"].includes(String(record(message).type)),
  );
  const last = spoken.findLastIndex((message) => record(message).type === "assistant");
  return spoken.flatMap((message, at) => {
    const { type, time, finish, error } = record(message);
    if (type !== "assistant") return [];
    const { created, completed } = record(time);
    const written = typeof created === "number" ? created : 0;
    if (at < last && written < busy) return [];
    const done = typeof completed === "number" ? completed : written;
    // Each text by itself: what follows a list after a tool call is not part of it.
    const texts = textsOf(message);
    const cut = !WHOLE.has(finish) || Boolean(error);
    const next = spoken[isLimitNotice(spoken[at + 1]) ? at + 2 : at + 1];
    const goesOn = finish === "length" && !error && record(next).type === "assistant";
    return texts.map((text, nth) => ({
      text,
      at: done || Date.now(),
      ...(cut && nth === texts.length - 1 ? { cut, goesOn } : {}),
    }));
  });
};

/** One stop controller per plugin: `onEvent` takes the host's event stream. */
export const createStopControl = (root: string, port: StopPort) => {
  return {
    onEvent: async (event: HostEvent): Promise<boolean> => {
      try {
        if (!RUN_ENDS.has(event.type)) return false;
        const { sessionID } = record(event.data);
        if (typeof sessionID !== "string") return false;
        const session = await port.getSession(sessionID);
        if (!session || session.parentID !== undefined) return false;
        if (!sameWorkspace(root, session.directory)) return false;
        const input = (lastMessage: string | null, stopHookActive = false): HookInput => ({
          host: "opencode",
          cwd: root,
          session: { id: sessionID, agentId: null, agentType: null, parentId: null },
          permissionMode: null,
          transcriptPath: null,
          event: { kind: "stop", lastMessage, stopHookActive },
        });
        const marker = sessionMarkerFile(input(null), sessionID);
        if (!marker) return false;
        const order = orderOf(event);
        const last = readSessionMarker(marker).runEnd;
        if (order <= last.order) return false;
        const finished =
          event.type === "session.execution.succeeded" &&
          session.outcome === "succeeded" &&
          !session.running;
        const messages = finished ? await port.messages(sessionID) : [];
        const lastMessage = lastAssistantText(messages);
        const ended = typeof event.created === "number" ? event.created : Date.now();
        recordRunAsks(input(lastMessage), answersOf(messages, session.busy), ended);
        // The run a hold started: it ends freely, however it ended. While the user
        // is away it may still go on, within the bounds of `awayStop`.
        if (last.free && !(finished && readAway())) {
          takeRunEnd(marker, order, false);
          return false;
        }
        // Only a run that finished on its own: an interrupted (Esc) or failed
        // one is never resumed.
        if (!finished) return false;
        if (await port.childRuns(sessionID)) return false;
        // A message sent meanwhile runs now: that run's own end is judged. Asked
        // last, since stopDecision counts the obligation as raised.
        const latest = await port.getSession(sessionID);
        if (!latest || latest.running) return false;
        const decision = stopDecision(input(lastMessage, last.free), OPENCODE_DESCRIPTOR);
        if (decision.kind !== "continue") {
          if (last.free) takeRunEnd(marker, order, false);
          return false;
        }
        if (!takeRunEnd(marker, order, true)) return false;
        await port.resume(sessionID, decision.reason);
        return true;
      } catch {
        // Fail open: the session stays idle.
        return false;
      }
    },
  };
};
