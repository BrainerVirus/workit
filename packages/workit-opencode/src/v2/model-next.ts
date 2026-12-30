// A session whose subscription is used up goes on with the next model of
// `models.lead` and comes back after the reset (docs/specs/next-model.md).
// The host's retry hook is where it happens: a request that a limit refused is
// sent again on the new model, so the run never fails and nothing is said twice.
// Every failure here means that nothing changes.
//
// Who set the model is in the session's file, written before each change: a
// session on any other model than that file says was put there by the person,
// and theirs always stays.
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  ALL,
  mayTidy,
  movedTo,
  nameOf,
  nearing,
  nextLead,
  nextLines,
  plainRef,
  readNext,
  sameChoice,
  sameModel,
  settled,
  stillOpen,
  WARM_MS,
  worthTidying,
  writeNext,
  type ModelRef,
  type Next,
  type NextState,
  type Reading,
} from "@workit-dev/core/src/next-model";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";
import { exhaustionFor } from "@workit-dev/core/src/core/model-fallback";
import { whenUsedUp, type WhenUsedUp } from "@workit-dev/core/src/core/role-models";
import type { HookInput } from "@workit-dev/core/hooks";
import { parseUsageLimit, recordUsageLimit } from "@workit-dev/core/src/hooks/model-limit";
import { hostLimit } from "./model-limit";
import { claudeReadings } from "./model-usage";

type Session = {
  parentID?: string;
  /** Absent while it runs on the host's default. */
  model?: ModelRef;
  outcome?: string;
  running?: boolean;
  busy?: number;
  idle?: number;
  updated?: number;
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
  previous?: ModelRef;
  native?: unknown;
  tokens?: Tokens;
  error?: { type?: unknown; message?: unknown; response?: unknown };
};
type Answer = { type?: string; model?: ModelRef; tokens?: Tokens; native?: unknown };
type Prompt = { text: string; files?: unknown; agents?: unknown; skills?: unknown };

/** A laptop that slept, or a mark that ended early: looked at again no later than this. */
const LOOK_MAX_MS = 5 * 60_000;
const LOOK_MIN_MS = 1_000;
/** Sessions looked at after a restart; an older one is found when it runs again. */
const RECENT = 50;
const AGAIN = { retry: true, delay: 0 } as const;
/** For the model, when the command goes on with a run that the limit ended. */
const GO_ON =
  "Workit: the last message of the user got no full answer, because the usage limit of the model was reached. Go on with it now.";

const sizeOf = ({ input, output, cache }: Tokens): number =>
  input + output + cache.read + cache.write;
/** Null for a session on the host's default. */
const modelOf = ({ model }: Session): ModelRef | null => (model ? plainRef(model) : null);
const samePlace = (one: ModelRef | null, other: ModelRef | null): boolean =>
  one && other ? sameChoice(one, other) : one === other;

export const createNextModel = (
  ctx: Context,
  root: string,
  /** The session, when it is one of this checkout; else null. */
  sessionOf: (sessionID: string) => Promise<Session | null>,
  helperRuns: (sessionID: string) => Promise<boolean>,
  /** A line for the person alone, when the session is idle. */
  show: (sessionID: string, line: string) => Promise<unknown>,
  /** When this plugin started: a run without a sign of life since then died with the server. */
  loaded: number,
) => {
  /** Per provider, from any session: the windows are the account's. */
  const readings = new Map<string, Reading[]>();
  /** The model each session's request went to. */
  const models = new Map<string, ModelRef>();
  /** Sessions that are not on their own model. */
  const away = new Set<string>();
  /** Changes since the session's last answer: never more than there are models. */
  const moves = new Map<string, number>();
  /** Models a refused request may be sent again for, once each until something answers. */
  const again = new Map<string, Set<string>>();
  /** Sessions whose request now is a compaction: the host asks that one again on the old model. */
  const compacting = new Set<string>();
  /** The line for when a compaction that Workit began is over: beside it, it would cost a turn. `always`: also true when that failed. */
  const tidying = new Map<string, { line: string; always: boolean }>();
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
  /** What the host calls its models, by `provider/model`, and its providers. */
  const names = new Map<string, string>();
  const providerNames = async () => await ctx.provider.list();
  const words = () => nextLines(configuredLocale(), names);
  const markOf = (model: ModelRef) => exhaustionFor(nameOf(model), "opencode");
  /** The setting, or `auto` where the person asked for it in this session (`command`). */
  const modeOf = ({ auto, home }: NextState): WhenUsedUp =>
    auto && (auto > Date.now() || home) ? "auto" : whenUsedUp(root);
  const known = async (): Promise<(model: ModelRef) => boolean> => {
    const [{ data }, providers] = await Promise.all([
      ctx.model.list(),
      // Only for their names.
      providerNames().catch(() => ({ data: [] })),
    ]);
    for (const { id, name } of providers.data) names.set(id, name);
    const has = new Set(data.map(nameOf));
    for (const model of data) if (model.name) names.set(nameOf(model), model.name);
    return (model) => has.has(nameOf(model));
  };
  /** Changes the model unless the person did meanwhile; asked right before it, since both take time. */
  const put = async (id: string, from: ModelRef | null, model: ModelRef): Promise<boolean> => {
    const now = await sessionOf(id);
    if (!now || !samePlace(modelOf(now), from)) return false;
    await ctx.session.switchModel({ sessionID: id, model });
    return true;
  };
  /** The session stays where it is, for good; `theirs`: where the person put it. */
  const stay = (id: string, theirs = false): void => {
    away.delete(id);
    const state = settled(readNext(inputOf(id)));
    const moved = theirs && state.moved ? { ...state.moved, theirs: true as const } : state.moved;
    writeNext(inputOf(id), { ...state, moved });
  };
  /** The same request once more, on the model that the session is on by then. */
  const askAgain = (id: string, event: Refused): void => {
    const asked = again.get(id) ?? new Set();
    const name = nameOf(event.model);
    if (compacting.has(id) || asked.has(name)) return;
    again.set(id, asked.add(name));
    event.decision = AGAIN;
  };
  const say = (state: NextState, ...lines: string[]): NextState => ({
    ...state,
    unsaid: [...(state.unsaid ?? []), ...lines],
  });
  /** Keeps `state`, and says that no model is left: once until the first of them is free. */
  const tellNone = (
    id: string,
    state: NextState,
    model: ModelRef,
    reset: number,
    all: Next,
  ): void => {
    const told = { provider: ALL, reset: all.free ?? reset };
    const left = state.moved && { ...state.moved, on: null };
    const lines = words().none(model, reset, all, modeOf(state) === "off");
    writeNext(
      inputOf(id),
      stillOpen(state.told, ALL, Date.now())
        ? { ...state, moved: left }
        : say({ ...state, moved: left, told }, ...lines),
    );
  };
  /** `state` with the session on `next`, written before the change: a crash from here on still finds the way back. */
  const leave = (
    id: string,
    state: NextState,
    { from, model, next }: { from: ModelRef | null; model: ModelRef; next: ModelRef },
    reset: number,
  ): boolean =>
    writeNext(inputOf(id), {
      ...state,
      home: state.home ?? model,
      on: next,
      from: from ?? undefined,
      moved: movedTo(state, nameOf(state.home ?? model), reset, next),
    });

  const onRetry = async (event: Refused): Promise<void> => {
    const id = String(event.sessionID);
    const model = plainRef(event.model);
    // A session on the default model names none.
    models.set(id, model);
    if (event.error.type === "aborted") return;
    if (modeOf(readNext(inputOf(id))) !== "auto") return;
    const [session, has] = await Promise.all([sessionOf(id), known()]);
    if (!session || session.parentID !== undefined) return;
    const { message, retryAfterMs } = event.error;
    const limit = recordUsageLimit(message, {
      cwd: root,
      host: "opencode",
      model: nameOf(model),
      said: hostLimit(event.error),
      retryAfterMs,
    });
    // The host tries a short fault again by itself; a plan's limit it may take for one.
    if (event.decision.retry && !limit) return;
    const at = modelOf(session);
    let state = readNext(inputOf(id));
    const ours = !!state.on && !!at && sameChoice(state.on, at);
    if (state.on && !ours) {
      // The person chose another model since.
      stay(id, true);
      state = settled(readNext(inputOf(id)));
    }
    if (at && !sameModel(at, model)) {
      // The session is elsewhere by now: by the person's pick, or by another request of the same moment.
      if (limit || ours) askAgain(id, event);
      return;
    }
    const moved = moves.get(id) ?? 0;
    // Another fault is the person's to see, unless Workit brought the session here and nothing answered yet.
    if (!limit && !(state.on && moved > 0)) return;
    const refused = [...(state.refused ?? []), ...(limit ? [] : [nameOf(model)])];
    const found = nextLead(root, model, has, { refused });
    const reset = Date.parse((markOf(state.home ?? model) ?? limit)?.until ?? "") || Date.now();
    const { next } = found;
    if (!next || moved > found.others) {
      tellNone(id, { ...state, refused }, model, reset, found);
      return;
    }
    // Its own variant, which the request may not name.
    if (!leave(id, { ...state, refused }, { from: at, model: at ?? model, next }, reset)) return;
    moves.set(id, moved + 1);
    try {
      if (await put(id, at, next)) away.add(id);
      else {
        writeNext(inputOf(id), settled(state));
        away.delete(id);
        if (limit) askAgain(id, event);
        return;
      }
    } catch {
      writeNext(inputOf(id), state);
      return;
    }
    askAgain(id, event);
  };

  /** Compacts before the next request, once per limit and only when there is much to carry over. */
  const tidy = (
    id: string,
    state: NextState,
    tokens: number,
    limit: { provider: string; reset: number },
    line?: string,
    always = false,
  ): boolean => {
    const now = Date.now();
    if (!mayTidy(state, tokens, limit.provider, now)) return false;
    // Written first: a crash from here on brings no second one.
    if (!writeNext(inputOf(id), { ...state, tidied: { ...limit, at: now } })) return false;
    ctx.session.compact({ sessionID: id, delivery: "steer" }).catch(() => {});
    if (line) tidying.set(id, { line, always });
    return true;
  };
  /** The compaction is over: its line waits for the end of the run now. */
  const tidied = (id: string, done: boolean): void => {
    compacting.delete(id);
    const own = tidying.get(id);
    tidying.delete(id);
    if (own && (done || own.always)) writeNext(inputOf(id), say(readNext(inputOf(id)), own.line));
  };

  /** After an answer: is its window nearly used up, or is the session on another model with all it had? */
  const consider = async (id: string, model: ModelRef, tokens: number): Promise<void> => {
    const { providerID } = model;
    const near = nearing(readings.get(providerID) ?? [], Date.now());
    if ((!near && !away.has(id)) || modeOf(readNext(inputOf(id))) === "off") return;
    const [session, has] = await Promise.all([sessionOf(id), known()]);
    if (!session || session.parentID !== undefined) return;
    // From here to the write nothing waits: another instance of this plugin looks at the same moment.
    const input = inputOf(id);
    const state = readNext(input);
    const mode = modeOf(state);
    if (!near) {
      const over = state.home && markOf(state.home);
      if (mode === "auto" && state.home && over)
        tidy(id, state, tokens, {
          provider: state.home.providerID,
          reset: Date.parse(over.until),
        });
      return;
    }
    const limit = { provider: providerID, reset: near.resetsAt };
    const found = nextLead(root, model, has, { refused: state.refused, spent: providerID });
    if (!found.next) {
      // This one still answers: that the others are out counts at its limit.
      if (!found.others) tellNone(id, state, model, near.resetsAt, found);
    } else if (mode === "auto") {
      tidy(id, state, tokens, limit, words().tidied(model, near, found.next));
    } else if (
      // With little to carry over, the line at the limit is enough.
      worthTidying(tokens) &&
      !stillOpen(state.told, providerID, Date.now())
    ) {
      writeNext(input, say({ ...state, told: limit }, ...words().askNear(model, near, found.next)));
    }
  };

  /** `ask`: the run failed at the limit; the line, unless it came before the limit already. */
  const onFailed = async ({ type, data }: { type: string; data?: unknown }): Promise<void> => {
    if (type !== "session.execution.failed") return;
    try {
      const { sessionID, error } = (data ?? {}) as EventData;
      const id = String(sessionID);
      if (typeof error?.message !== "string") return;
      const { message } = error;
      // The host may call a plan's limit another fault: its words count too.
      if (hostLimit({ ...error, message }) === false && !parseUsageLimit(message)) return;
      const [session, has] = await Promise.all([sessionOf(id), known()]);
      const model = session?.model ?? models.get(id);
      const mark = model && markOf(model);
      if (!session || session.parentID !== undefined || !model || !mark) return;
      const state = readNext(inputOf(id));
      if (modeOf(state) !== "ask") return;
      const reset = Date.parse(mark.until);
      const found = nextLead(root, model, has);
      if (!found.next) tellNone(id, state, model, reset, found);
      else if (!stillOpen(state.told, model.providerID, Date.now()))
        writeNext(
          inputOf(id),
          say(
            { ...state, told: { provider: model.providerID, reset } },
            ...words().askHit(model, reset, found.next),
          ),
        );
      flush(id);
    } catch {
      // The host shows its own error.
    }
  };

  /** Says what was not said yet. Taken out of the file first: two instances of this plugin see the same moment. */
  const flush = (id: string): void => {
    const state = readNext(inputOf(id));
    const lines = [...words().unsaid(state)];
    if (!lines.length) return;
    if (!writeNext(inputOf(id), { ...state, moved: undefined, unsaid: undefined })) return;
    const showAll = async (): Promise<void> => {
      for (; lines.length; lines.shift()) await show(id, lines[0]);
    };
    showAll().catch(() => {
      const now = readNext(inputOf(id));
      writeNext(inputOf(id), { ...now, unsaid: [...lines, ...(now.unsaid ?? [])] });
    });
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
  const atWork = ({ running, busy = 0, updated = 0 }: Session): boolean =>
    running === true && Math.max(busy, updated) >= loaded;
  /** In a pause so long that the other model's cache is cold too: then the way back costs nothing. */
  const comeBack = async (id: string): Promise<void> => {
    const turn = turns.get(id);
    const [session, helper] = await Promise.all([
      sessionOf(id),
      helperRuns(id),
      // After a restart: the lines that were not said yet name them.
      names.size || known().catch(() => {}),
    ]);
    if (!session || atWork(session) || turns.get(id) !== turn) return;
    const at = modelOf(session);
    let state = readNext(inputOf(id));
    // A way back that a crash cut off: the change was written, and not made.
    const begun = !!state.home && !!state.on && sameChoice(state.home, state.on);
    if (!begun) {
      flush(id);
      state = readNext(inputOf(id));
    }
    const { home, on } = state;
    if (!home) return void away.delete(id);
    if (at && sameChoice(at, home)) {
      stay(id);
      return flush(id);
    }
    // The person changed it while nobody listened: that stays.
    const theirs = at && !samePlace(at, (begun ? state.from : on) ?? null);
    if (theirs) {
      stay(id, true);
      return flush(id);
    }
    const over = markOf(home);
    const pause = Math.max(session.idle ?? 0, session.busy ?? 0) + WARM_MS - Date.now();
    if (over || helper || session.undoStaged || pause > 0 || modeOf(state) !== "auto")
      return arm(id, Math.max(pause, over ? Date.parse(over.until) - Date.now() : LOOK_MAX_MS));
    const back = begun
      ? state
      : say({ ...state, on: home, from: at ?? undefined }, words().back(home));
    if (!writeNext(inputOf(id), back)) return;
    try {
      if (!(await put(id, at, home))) {
        writeNext(inputOf(id), settled(state));
        away.delete(id);
        return;
      }
    } catch {
      writeNext(inputOf(id), state);
      return arm(id, LOOK_MAX_MS);
    }
    away.delete(id);
    flush(id);
  };

  /** The person's own change ends it: the session stays where they put it, until its next limit. */
  const onSelected = async (id: string, model: ModelRef, previous?: ModelRef): Promise<void> => {
    const { home, on, from } = readNext(inputOf(id));
    if (!home || !on) return;
    if (!sameChoice(on, model)) {
      // Told late: by now the session may be where Workit put it.
      const session = await sessionOf(id);
      const now = readNext(inputOf(id)).on;
      if (session?.model && now && sameChoice(session.model, now)) return;
      drop(id);
      return stay(id, true);
    }
    if (previous && !(from && sameChoice(previous, from))) {
      // Their pick came in the same moment, and Workit's change went over it.
      drop(id);
      stay(id, true);
      await ctx.session.switchModel({ sessionID: id, model: plainRef(previous) });
    } else if (sameChoice(home, on)) stay(id);
  };

  /** The model, the size and the window of a session, also after a restart: its messages say them. */
  const lastOf = async (id: string, session: Session) => {
    const messages = (await ctx.session.context({ sessionID: id })) as readonly Answer[];
    const answers = messages.filter(({ type, tokens }) => type === "assistant" && tokens);
    const last = answers.at(-1);
    const model = modelOf(session) ?? models.get(id) ?? (last?.model && plainRef(last.model));
    const said = answers.findLast(
      (one) => one.model?.providerID === model?.providerID && claudeReadings(one.native).length,
    );
    if (model && said && !readings.has(model.providerID))
      readings.set(model.providerID, claudeReadings(said.native));
    return { model, tokens: last?.tokens ? sizeOf(last.tokens) : 0 };
  };
  /**
   * `/workit-next-model`: what `auto` would do now, for this session and until
   * this limit is over. With words behind it they are the next message.
   */
  const command = async (id: string, prompt: Prompt, delivery: unknown): Promise<void> => {
    const [session, has] = await Promise.all([sessionOf(id), known()]);
    if (!session || session.parentID !== undefined) return;
    const { model, tokens } = await lastOf(id, session);
    const state = readNext(inputOf(id));
    const next = async (compacts = false): Promise<void> => {
      if (prompt.text.trim())
        await ctx.session.prompt({ ...prompt, sessionID: id, delivery } as Parameters<
          Context["session"]["prompt"]
        >[0]);
      else if (session.running !== true && !compacts) flush(id);
    };
    if (!model) return next();
    const { providerID } = model;
    const now = Date.now();
    const mark = markOf(model);
    const near = nearing(readings.get(providerID) ?? [], now)?.resetsAt;
    const told = [state.told, state.tidied].find((one) => stillOpen(one, providerID, now))?.reset;
    const reset = mark ? Date.parse(mark.until) : (near ?? told);
    if (!reset) {
      writeNext(inputOf(id), say(state, words().noNeed(model)));
      return next();
    }
    const found = nextLead(root, model, has, { spent: providerID });
    if (!found.next) {
      tellNone(id, { ...state, told: undefined }, model, reset, found);
      return next();
    }
    const auto = { ...state, auto: reset, refused: undefined };
    if (!mark) {
      if (!writeNext(inputOf(id), auto)) return;
      const ready = words().ready(model, found.next);
      const begun = tidy(id, auto, tokens, { provider: providerID, reset }, ready, true);
      if (!begun) writeNext(inputOf(id), say(readNext(inputOf(id)), ready));
      return next(begun);
    }
    const at = modelOf(session);
    if (!leave(id, auto, { from: at, model, next: found.next }, reset)) return;
    if (!(await put(id, at, found.next))) return void writeNext(inputOf(id), settled(state));
    away.add(id);
    if (prompt.text.trim() || session.outcome !== "failed") return next();
    await ctx.session.synthetic({
      sessionID: id,
      text: GO_ON,
      description: words().change(model, found.next),
      delivery: "steer",
      resume: true,
    });
  };

  return {
    command,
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
      const { sessionID, model, previous, native, tokens } = (data ?? {}) as EventData;
      if (typeof sessionID !== "string") return;
      if (type === "session.step.started" && model) models.set(sessionID, plainRef(model));
      else if (type === "session.step.ended") {
        const ran = models.get(sessionID);
        if (!ran || !tokens) return;
        if (tokens.output > 0) {
          moves.delete(sessionID);
          again.delete(sessionID);
        }
        const found = claudeReadings(native);
        if (found.length) readings.set(ran.providerID, found);
        consider(sessionID, ran, sizeOf(tokens)).catch(() => {});
      } else if (type === "session.model.selected" && model)
        onSelected(sessionID, model, previous).catch(() => {});
      else if (type === "session.compaction.failed") tidied(sessionID, false);
      else if (type === "session.compaction.ended") tidied(sessionID, true);
      else if (type === "session.execution.started") {
        drop(sessionID);
        // It may have left before this server started.
        if (readNext(inputOf(sessionID)).home) away.add(sessionID);
      }
      if (/^session\.execution\.(?:succeeded|failed|interrupted)$/u.test(type)) {
        flush(sessionID);
        again.delete(sessionID);
        if (away.has(sessionID)) arm(sessionID, WARM_MS);
      } else if (type === "session.deleted")
        for (const each of [models, away, moves, again, compacting, tidying, timers])
          each.delete(sessionID);
    },
    /** After a restart: the sessions that are still on another model, or have a line to say. */
    resume: async (): Promise<void> => {
      try {
        const { data } = await ctx.session.list({ directory: root, limit: RECENT });
        for (const { id, parentID } of data) {
          if (parentID !== undefined) continue;
          const { home, moved, unsaid } = readNext(inputOf(String(id)));
          if (home) away.add(String(id));
          if (home || moved || unsaid) arm(String(id), 0);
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
