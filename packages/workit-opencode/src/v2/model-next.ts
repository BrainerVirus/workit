// A session whose subscription is used up goes on with the next model of
// `models.lead` and comes back after the reset (docs/specs/smart-breaks.md,
// "Before a usage limit"). The host's retry hook is where it happens: a request
// that a limit refused is sent again on the new model, so the run never fails
// and nothing is said twice. Every failure here means that nothing changes.
import type { Context } from "@opencode/plugin/promise/plugin";
import { breakPossible, WARM_MS } from "@workit-dev/core/src/breaks";
import {
  ALL,
  nameOf,
  nearing,
  nextLead,
  nextLines,
  plainRef,
  readNext,
  sameChoice,
  sameModel,
  stillOpen,
  writeNext,
  type ModelRef,
  type Next,
  type NextState,
  type Reading,
} from "@workit-dev/core/src/breaks-limit";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";
import { exhaustionFor } from "@workit-dev/core/src/core/model-fallback";
import { whenUsedUp } from "@workit-dev/core/src/core/role-models";
import type { HookInput } from "@workit-dev/core/hooks";
import { recordUsageLimit } from "@workit-dev/core/src/hooks/model-limit";
import { hostLimit } from "./model-limit";
import { claudeReadings } from "./model-usage";

type Session = {
  parentID?: string;
  model?: ModelRef;
  running?: boolean;
  idle?: number;
  undoStaged?: string;
};
type Refused = {
  readonly sessionID: unknown;
  readonly model: ModelRef;
  readonly error: { type?: unknown; message: string; response?: unknown; retryAfterMs?: number };
  readonly attempt: number;
  decision: { retry: false } | { retry: true; delay: number };
};
type Tokens = { input: number; output: number; cache: { read: number; write: number } };
type EventData = {
  sessionID?: unknown;
  model?: ModelRef;
  native?: unknown;
  tokens?: Tokens;
  error?: { type?: unknown; message?: unknown; response?: unknown };
};

/** A laptop that slept, or a mark that ended early: looked at again no later than this. */
const LOOK_MAX_MS = 5 * 60_000;
const LOOK_MIN_MS = 1_000;
/** Sessions looked at after a restart; an older one is found when it runs again. */
const RECENT = 50;
const AGAIN = { retry: true, delay: 0 } as const;

export const createNextModel = (
  ctx: Context,
  root: string,
  /** The session, when it is one of this checkout; else null. */
  sessionOf: (sessionID: string) => Promise<Session | null>,
  helperRuns: (sessionID: string) => Promise<boolean>,
  breaks: {
    show: (sessionID: string, line: string) => Promise<unknown>;
    early: (sessionID: string, tokens: number) => boolean;
  },
) => {
  /** Per provider, from any session: the windows are the account's. */
  const readings = new Map<string, Reading[]>();
  /** The model each session's request went to. */
  const models = new Map<string, ModelRef>();
  /** Sessions that are not on their own model. */
  const away = new Set<string>();
  /** Changes of the model that Workit asked for, until the host tells of them. */
  const asked = new Map<string, ModelRef[]>();
  /** Changes since the session's last answer: never more than there are models. */
  const moves = new Map<string, number>();
  /** Sessions whose request now is a compaction: the host asks that one again on the old model. */
  const compacting = new Set<string>();
  /** The line of a compaction that Workit began, for when it is done. */
  const tidying = new Map<string, string>();
  /** Lines that wait until the run ends: in it they could cost a turn. */
  const lines = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Counts what makes a look at a session old. */
  const turns = new Map<string, number>();

  const inputOf = (id: string): HookInput => ({
    host: "opencode",
    cwd: root,
    session: { id, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  });
  const words = () => nextLines(configuredLocale());
  const markOf = (model: ModelRef) => exhaustionFor(nameOf(model), "opencode");
  const known = async (): Promise<(model: ModelRef) => boolean> => {
    const { data } = await ctx.model.list();
    const names = new Set(data.map(({ id, providerID }) => `${providerID}/${id}`));
    return (model) => names.has(nameOf(model));
  };
  const switchTo = async (sessionID: string, model: ModelRef): Promise<void> => {
    asked.set(sessionID, [...(asked.get(sessionID) ?? []), model]);
    await ctx.session.switchModel({ sessionID, model });
  };
  /** Keeps `state`, and says that no model is left: once until the first of them is free, and never when that cannot be kept. */
  const tellNone = (id: string, state: NextState, who: string, reset: number, all: Next): void => {
    const input = inputOf(id);
    if (stillOpen(state.told, ALL, Date.now())) return void writeNext(input, state);
    if (writeNext(input, { ...state, told: { provider: ALL, reset: all.free ?? reset } }))
      lines.set(id, words().none(who, reset, all));
  };

  const onRetry = async (event: Refused): Promise<void> => {
    const id = String(event.sessionID);
    const model = plainRef(event.model);
    // A session on the default model names none.
    models.set(id, model);
    if (event.decision.retry || event.error.type === "aborted" || whenUsedUp(root) !== "auto")
      return;
    const [session, has] = await Promise.all([sessionOf(id), known()]);
    if (!session || session.parentID !== undefined) return;
    const input = inputOf(id);
    let state = readNext(input);
    // The person chose another model while nobody listened.
    if (state.on && session.model && !sameChoice(state.on, session.model))
      state = { told: state.told, tidied: state.tidied };
    if (state.on && !sameModel(state.on, model)) {
      // Two requests of one moment: the other one has moved the session already.
      if (event.attempt <= 2 && !compacting.has(id)) event.decision = AGAIN;
      return;
    }
    const { message, retryAfterMs } = event.error;
    const limit = recordUsageLimit(message, {
      cwd: root,
      host: "opencode",
      model: nameOf(model),
      said: hostLimit(event.error),
      retryAfterMs,
    });
    const moved = moves.get(id) ?? 0;
    // Another fault is the person's to see, unless Workit brought the session here and nothing answered yet.
    if (!limit && !(state.on && moved > 0)) return;
    const refused = [...(state.refused ?? []), ...(limit ? [] : [nameOf(model)])];
    const found = nextLead(root, model, has, { refused });
    const reset = Date.parse((limit ?? markOf(state.home ?? model))?.until ?? "") || Date.now();
    const { next } = found;
    if (!next || moved > found.others) {
      tellNone(id, { ...state, refused }, nameOf(model), reset, found);
      return;
    }
    // Written first: a crash from here on still finds the way back.
    if (!writeNext(input, { ...state, home: state.home ?? model, on: next, refused })) return;
    moves.set(id, moved + 1);
    try {
      await switchTo(id, next);
    } catch {
      writeNext(input, state);
      return;
    }
    away.add(id);
    lines.set(id, words().wentOn(nameOf(state.home ?? model), reset, next));
    if (!compacting.has(id)) event.decision = AGAIN;
  };

  /** After an answer: is its window nearly used up, or is the session on another model with all it had? */
  const consider = async (id: string, model: ModelRef, tokens: number): Promise<void> => {
    const { providerID } = model;
    const near = nearing(readings.get(providerID) ?? [], Date.now());
    if (!near && !away.has(id)) return;
    const mode = whenUsedUp(root);
    if (mode === "off") return;
    const [session, has] = await Promise.all([sessionOf(id), known()]);
    if (!session || session.parentID !== undefined) return;
    // From here to the write nothing waits: another instance of this plugin looks at the same moment.
    const input = inputOf(id);
    const state = readNext(input);
    const tidy = (limit: { provider: string; reset: number }, line?: string): void => {
      if (!breakPossible(tokens) || stillOpen(state.tidied, limit.provider, Date.now())) return;
      if (!writeNext(input, { ...state, tidied: limit }) || !breaks.early(id, tokens)) return;
      if (line) tidying.set(id, line);
    };
    if (!near) {
      const over = state.home && markOf(state.home);
      if (mode === "auto" && state.home && over)
        tidy({ provider: state.home.providerID, reset: Date.parse(over.until) });
      return;
    }
    const limit = { provider: providerID, reset: near.resetsAt };
    const found = nextLead(root, model, has, { refused: state.refused, spent: providerID });
    if (!found.next) {
      tellNone(id, state, providerID, near.resetsAt, found);
    } else if (mode === "auto") {
      tidy(limit, words().tidied(providerID, near, found.next));
    } else if (
      // With little to carry over, the line at the limit is enough.
      breakPossible(tokens) &&
      !stillOpen(state.told, providerID, Date.now()) &&
      writeNext(input, { ...state, told: limit })
    ) {
      lines.set(id, words().askNear(providerID, near, found.next));
    }
  };

  /** `ask`: the run failed at the limit; the line, unless it came before the limit already. */
  const onFailed = async ({ type, data }: { type: string; data?: unknown }): Promise<void> => {
    if (type !== "session.execution.failed" || whenUsedUp(root) !== "ask") return;
    try {
      const { sessionID, error } = (data ?? {}) as EventData;
      const id = String(sessionID);
      if (typeof error?.message !== "string") return;
      if (hostLimit({ ...error, message: error.message }) === false) return;
      const [session, has] = await Promise.all([sessionOf(id), known()]);
      const model = session?.model ?? models.get(id);
      const mark = model && markOf(model);
      if (!session || session.parentID !== undefined || !model || !mark) return;
      const input = inputOf(id);
      const state = readNext(input);
      const reset = Date.parse(mark.until);
      const found = nextLead(root, model, has);
      if (!found.next) {
        tellNone(id, state, nameOf(model), reset, found);
      } else if (
        !stillOpen(state.told, model.providerID, Date.now()) &&
        writeNext(input, { ...state, told: { provider: model.providerID, reset } })
      ) {
        lines.set(id, words().askHit(nameOf(model), reset, found.next));
      }
      flush(id);
    } catch {
      // The host shows its own error.
    }
  };

  const flush = (id: string): void => {
    const line = lines.get(id);
    lines.delete(id);
    if (line) breaks.show(id, line).catch(() => {});
  };
  const drop = (id: string): void => {
    turns.set(id, (turns.get(id) ?? 0) + 1);
    clearTimeout(timers.get(id));
    timers.delete(id);
  };
  const arm = (id: string, wait: number): void => {
    clearTimeout(timers.get(id));
    const timer = setTimeout(
      () => {
        timers.delete(id);
        comeBack(id).catch(() => {});
      },
      Math.min(LOOK_MAX_MS, Math.max(LOOK_MIN_MS, wait)),
    );
    timer.unref();
    timers.set(id, timer);
  };
  /** In a pause so long that the other model's cache is cold too: then the way back costs nothing. */
  const comeBack = async (id: string): Promise<void> => {
    const turn = turns.get(id);
    const [session, helper] = await Promise.all([sessionOf(id), helperRuns(id)]);
    if (!session || session.running !== false || session.idle === undefined) return;
    if (turns.get(id) !== turn) return;
    const input = inputOf(id);
    const state = readNext(input);
    if (!state.home) return void away.delete(id);
    const over = markOf(state.home);
    const pause = session.idle + WARM_MS - Date.now();
    if (over || helper || session.undoStaged || pause > 0 || whenUsedUp(root) !== "auto")
      return arm(id, Math.max(pause, over ? Date.parse(over.until) - Date.now() : LOOK_MAX_MS));
    if (session.model && state.on && !sameChoice(session.model, state.on)) {
      // The person changed it while nobody listened: that stays.
      away.delete(id);
      writeNext(input, { told: state.told, tidied: state.tidied });
      return;
    }
    if (!writeNext(input, { told: state.told, tidied: state.tidied })) return;
    away.delete(id);
    try {
      await switchTo(id, state.home);
    } catch {
      away.add(id);
      writeNext(input, state);
      return arm(id, LOOK_MAX_MS);
    }
    await breaks.show(id, words().back(state.home));
  };

  /** The person's own change ends it: the session stays where they put it, until its next limit. */
  const onSelected = (id: string, model: ModelRef): void => {
    const own = asked.get(id) ?? [];
    const at = own.findIndex((one) => sameChoice(one, model));
    if (at >= 0) return void asked.set(id, own.toSpliced(at, 1));
    if (!away.has(id)) return;
    const input = inputOf(id);
    const state = readNext(input);
    if (state.on && sameChoice(state.on, model)) return;
    away.delete(id);
    drop(id);
    writeNext(input, { told: state.told, tidied: state.tidied });
  };

  return {
    onRetry: async (event: Refused): Promise<void> => {
      try {
        await onRetry(event);
      } catch {
        // The host goes on as it would without Workit.
      }
    },
    /** What the next request of the session is; its hook runs before the request does. */
    asks: (sessionID: string, compaction: boolean): void => {
      if (compaction) compacting.add(sessionID);
      else compacting.delete(sessionID);
    },
    read: (providerID: string, found: Reading[]): void => {
      if (found.length) readings.set(providerID, found);
    },
    onFailed,
    onEvent: ({ type, data }: { type: string; data?: unknown }): void => {
      const { sessionID, model, native, tokens } = (data ?? {}) as EventData;
      if (typeof sessionID !== "string") return;
      if (type === "session.step.started" && model) models.set(sessionID, plainRef(model));
      else if (type === "session.step.ended") {
        const ran = models.get(sessionID);
        if (!ran || !tokens) return;
        if (tokens.output > 0) moves.delete(sessionID);
        const found = claudeReadings(native);
        if (found.length) readings.set(ran.providerID, found);
        const { input, output, cache } = tokens;
        consider(sessionID, ran, input + output + cache.read + cache.write).catch(() => {});
      } else if (type === "session.model.selected" && model) onSelected(sessionID, model);
      else if (type === "session.compaction.failed") {
        compacting.delete(sessionID);
        tidying.delete(sessionID);
      } else if (type === "session.compaction.ended") {
        compacting.delete(sessionID);
        const line = tidying.get(sessionID);
        tidying.delete(sessionID);
        if (line) lines.set(sessionID, line);
      } else if (type === "session.execution.started") {
        drop(sessionID);
        // It may have left before this server started.
        if (readNext(inputOf(sessionID)).home) away.add(sessionID);
      }
      if (/^session\.execution\.(?:succeeded|failed|interrupted)$/u.test(type)) {
        flush(sessionID);
        asked.delete(sessionID);
        if (away.has(sessionID)) arm(sessionID, WARM_MS);
      } else if (type === "session.deleted")
        for (const each of [models, away, asked, moves, compacting, tidying, lines, timers])
          each.delete(sessionID);
    },
    /** After a restart: the sessions that are still on another model. */
    resume: async (): Promise<void> => {
      try {
        const { data } = await ctx.session.list({ directory: root, limit: RECENT });
        for (const { id, parentID } of data) {
          if (parentID !== undefined || !readNext(inputOf(String(id))).home) continue;
          away.add(String(id));
          arm(String(id), 0);
        }
      } catch {
        // Its next run finds it.
      }
    },
    stop: (): void => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
};
