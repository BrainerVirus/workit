// When a long session tidies up (docs/specs/smart-breaks.md): the moment, the
// setting and the words. A host adapter brings the facts and its own compaction.
// Nothing here waits, asks a model or reads a clock of its own.
import fs from "node:fs";
import path from "node:path";
import { readCatchUp } from "./catch-up";
import { runningChecks } from "./catch-up-checks";
import { clockOf } from "./catch-up-words";
import { configDir, editConfigFile } from "./core/config";
import { stateDir } from "./core/workit-paths.mjs";
import { resolveWorkspace } from "./core/workspaces";
import { personSession } from "./hooks/person-seen";
import type { HookInput } from "./hooks/protocol";
import { sessionMarkerFile } from "./hooks/session-marker";

const MINUTE = 60_000;
/** Tokens that a request still has right after a compaction: instructions, tools, the summary (measured). */
const FLOOR = 77_500;
/** With less room than this above the floor the next break would come too soon. */
const ROOM = 60_000;
/** A break is worth it above this, or above half the window. */
const LIMIT = 200_000;
/** From here on any end of a turn is a moment. */
const LARGE = 300_000;
/** The person writes again after a median of 99 seconds. */
const TYPED_MS = 3 * MINUTE;
/** So long after the last answer it is a pause. */
const PAUSE_MS = 4 * MINUTE;
/** The provider keeps the cached context for five minutes; later the break itself would pay for all of it. */
export const WARM_MS = 4 * MINUTE + 50_000;
/** A break that leaves more than this part brought too little. */
const LEFT = 0.7;
/** Whatever the rest here says: a session starts no second break by itself within this. */
const EVERY_MS = 10 * MINUTE;
/** After a break that failed, times how many did in a row. */
const RETRY_MS = 30 * MINUTE;
/** So many failures in a row, and it stops. */
const MOST_FAILS = 2;
/** Two breaks within so many requests: something fills the context again at once. */
const SOON = 50;

export type BreakFacts = {
  /** Tokens of the session's last request with its answer. */
  tokens: number;
  /** The model's window. */
  window: number;
  /** When the session's last run ended (epoch ms). */
  idle: number;
  /** When the model last answered in this session. */
  answered: number;
  /** The person's last message, `!` line or answer to a question; null when none is known. */
  typed: number | null;
  /** A helper, a background command or a check of the session is at work. */
  runs: boolean;
  /** The piece that landed since the last compaction. */
  piece: string | null;
  /** Requests since the last compaction, and the tokens of the first one; null when there was none. */
  since: { requests: number; first: number } | null;
};

/** What the last break of a session was, so that it happens once. */
export type BreakState = {
  /** The `idle` of the moment it was taken at. */
  idle?: number;
  /** When it was started. */
  at?: number;
  /** Failures in a row. A break counts as one until its summary is there: so does a crash. */
  fails?: number;
  /** The setting, and when it was set, as of that failure. */
  settings?: string;
  /** The person was told that it stopped. */
  told?: boolean;
  /** What `before` and `soon` are once it succeeds. */
  pending?: { before: number; soon: boolean };
  /** The tokens before the last one that succeeded. */
  before?: number;
  /** It came soon after the one before. */
  soon?: boolean;
  /** The moment the person was told of. */
  said?: string;
};

export type Moment = { at: number; why: "piece" | "large" | "pause" };

/** Whether there is any model for which it could be: all that is known when a run ends. */
export const breakPossible = (tokens: number): boolean => tokens > FLOOR + ROOM;

/** Whether a break can be worth it at all, before anything else is read. */
export const breakWorth = (tokens: number, window: number): boolean => {
  const limit = Math.min(LIMIT, window / 2);
  return limit >= FLOOR + ROOM && tokens > limit;
};

/**
 * The next good moment (epoch ms) while nothing changes, or null. Asked again
 * when it has come, with the facts of then; `now` past the warm cache is none.
 */
export const nextMoment = (facts: BreakFacts, state: BreakState, now: number): Moment | null => {
  const { tokens, window, idle, typed, runs, piece, since, answered } = facts;
  if (!breakWorth(tokens, window) || state.idle === idle) return null;
  if (startedLately(state, now) || !mayRetry(state, answered, now)) return null;
  const poor = state.before !== undefined && since !== null && since.first > state.before * LEFT;
  if ((poor || state.soon) && piece === null) return null;
  const settled = Math.max(idle, typed === null ? 0 : typed + TYPED_MS);
  const moments: Moment[] = [
    ...(piece !== null && !runs ? [{ at: settled, why: "piece" as const }] : []),
    ...(tokens > LARGE ? [{ at: settled, why: "large" as const }] : []),
    ...(tokens > LIMIT && !runs ? [{ at: idle + PAUSE_MS, why: "pause" as const }] : []),
  ];
  const next = moments.toSorted((a, b) => a.at - b.at)[0];
  return next && Math.max(next.at, now) <= idle + WARM_MS ? next : null;
};

/**
 * The hard ceiling, apart from every other rule and asked right before a start:
 * at most one in ten minutes, whatever failed, ended or was read wrongly.
 */
export const startedLately = ({ at }: BreakState, now: number): boolean =>
  at !== undefined && Math.abs(now - at) < EVERY_MS;

/** Whether it gave up: only a compaction that succeeds or a `--set` ends that. */
export const gaveUp = ({ fails = 0 }: BreakState): boolean => fails >= MOST_FAILS;

/** After a failure: a run of real work since, and a wait. */
const mayRetry = ({ at = 0, fails = 0 }: BreakState, answered: number, now: number): boolean =>
  fails === 0 || (fails < MOST_FAILS && answered > at && now - at >= RETRY_MS * fails);

/** The state with the break that begins now, as a failure until `breakDone`: written first, so a crash in it counts too. */
export const breakBegins = (
  { idle, tokens, since }: Pick<BreakFacts, "idle" | "tokens" | "since">,
  state: BreakState,
  now: number,
): BreakState => ({
  ...state,
  idle,
  at: now,
  fails: (state.fails ?? 0) + 1,
  settings: settingsNow(),
  pending: {
    before: tokens,
    soon: state.before !== undefined && since !== null && since.requests < SOON,
  },
});

/** Any compaction that succeeded, also the person's own. */
export const breakDone = ({
  pending,
  fails: _fails,
  told: _told,
  ...state
}: BreakState): BreakState => ({
  ...state,
  ...pending,
});

/** The state as it counts now: the person who sets the mode, also to the same one, lets it try again. */
export const forSettings = (state: BreakState): BreakState =>
  state.fails && state.settings !== settingsNow()
    ? { ...state, fails: 0, told: undefined, pending: undefined }
    : state;

/** What the ledger knows of the session: the last piece that landed after `after`, and a check at work. */
export const landedSince = (
  input: HookInput,
  after: number,
): { piece: string | null; checks: boolean } => {
  const state = readCatchUp(input.cwd, {
    session: input.session.id,
    env: process.env,
    running: runningChecks,
    until: Date.now() + 2_000,
  });
  if (!state.ok) return { piece: null, checks: false };
  const { merged, released } = state.value.done;
  const landed = [
    ...merged.map(({ pr, at }) => ({ name: `#${pr}`, at })),
    ...released.map(({ tag, at }) => ({ name: tag, at })),
  ]
    .filter(({ at }) => Date.parse(at) > after)
    .toSorted((a, b) => a.at.localeCompare(b.at));
  return {
    piece: landed.at(-1)?.name ?? null,
    checks: state.value.running.some(({ kind }) => kind === "check"),
  };
};

const isState = (value: unknown): value is BreakState =>
  typeof value === "object" &&
  value !== null &&
  (["at", "fails", "idle"] as const).every((key) => {
    const part = (value as Record<string, unknown>)[key];
    return part === undefined || typeof part === "number";
  });

/** What Workit keeps of one session, beside its marker; null outside a workspace. */
export const sessionStateFile = (input: HookInput, kind: "break" | "next"): string | null => {
  const at = personSession(input);
  return at && `${sessionMarkerFile(input, at.session, at.store)}.${kind}`;
};

/**
 * Nothing without a file. One that is damaged or cannot be read may be of a
 * break a moment ago, so it counts as one that started now, and is replaced
 * where that is possible: else it would count so for ever.
 */
export const readBreak = (input: HookInput): BreakState => {
  const file = sessionStateFile(input, "break");
  if (!file) return {};
  try {
    const state: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isState(state)) return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  }
  const now: BreakState = { at: Date.now() };
  writeBreak(input, now);
  return now;
};

/** False when it cannot be kept: then there is no break, since nobody could tell that it was. */
export const writeBreak = (input: HookInput, state: BreakState): boolean => {
  try {
    const file = sessionStateFile(input, "break");
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
};

export const BREAK_MODES = ["ask", "auto", "off"] as const;
export type BreakMode = (typeof BREAK_MODES)[number];
export const isBreakMode = (value: unknown): value is BreakMode =>
  (BREAK_MODES as readonly unknown[]).includes(value);

/** The setting with the time of the last `--set`, so the same mode set again counts too; empty without one. */
const settingsNow = (): string => {
  try {
    const file = path.join(configDir(), "config.json");
    const { breaks, breaksSetAt }: { breaks?: unknown; breaksSetAt?: unknown } = JSON.parse(
      fs.readFileSync(file, "utf8"),
    );
    return JSON.stringify([breaks, breaksSetAt]);
  } catch {
    return "";
  }
};

/** `breaks` in config.json: one mode, or a default and one per workspace. */
type Setting = { default?: unknown; workspaces?: Record<string, unknown> };
const settingOf = (value: unknown): Setting =>
  typeof value === "object" && value !== null ? value : { default: value };

/** The workspace of `cwd`; null without one. */
export const breaksWorkspace = (cwd: string): string | null => {
  try {
    return resolveWorkspace(cwd)?.name ?? null;
  } catch {
    return null;
  }
};

/** `auto` when nobody set it; `ask` when somebody set what cannot be read. */
export const breakMode = (cwd: string): BreakMode => {
  try {
    const file = path.join(configDir(), "config.json");
    const { breaks } = JSON.parse(fs.readFileSync(file, "utf8")) as { breaks?: unknown };
    const { default: general, workspaces } = settingOf(breaks);
    // Not `breaksWorkspace`: with a workspace that cannot be found out, its own mode is unknown.
    const own = workspaces && workspaces[resolveWorkspace(cwd)?.name ?? ""];
    const mode = own ?? general ?? "auto";
    return isBreakMode(mode) ? mode : "ask";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "auto" : "ask";
  }
};

/** True once in a person's setup: the first time that a session was tidied up. False where that cannot be kept. */
export const firstBreak = (): boolean => {
  try {
    const dir = stateDir(process.env);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "breaks-told"), "", { flag: "wx" });
    return true;
  } catch {
    return false;
  }
};

/** Set it for every session, or for `workspace` alone; keeps every other key, and throws when it cannot. */
export const writeBreakMode = (mode: BreakMode, workspace: string | null): void =>
  editConfigFile(path.join(configDir(), "config.json"), ({ raw, write }) => {
    const data = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    const setting = settingOf(data.breaks);
    const workspaces = { ...setting.workspaces, ...(workspace ? { [workspace]: mode } : {}) };
    const base = workspace ? setting.default : mode;
    const breaks = Object.keys(workspaces).length
      ? { ...(base === undefined ? {} : { default: base }), workspaces }
      : base;
    write(
      `${JSON.stringify({ ...data, breaks, breaksSetAt: new Date().toISOString() }, null, 2)}\n`,
    );
  });

/** Each a row of its own on the screen: one thought, and short enough for a narrow window (breaks-limit.ts). */
const EN = {
  ask: (size: string) => [
    `A good moment to tidy up this session (${size} tokens): /compact`,
    "Workit does it by itself with: workit breaks --set auto",
  ],
  began: (clock: string, after: string | null) =>
    `This session was tidied up at ${clock}${after ? `, after ${after}` : ""}. All of it still stands above.`,
  ended: (before: string, summary: string) =>
    `${before} tokens before, now a summary of ${summary}. What runs and what is open stays.`,
  first:
    "Workit did this so that answers come quicker and cheaper. Never again: workit breaks --set off",
  never: "Not by itself: workit breaks --set ask",
  stopped: [
    "This session could not be tidied up, twice in a row, so Workit no longer tries here.",
    "To see why: /compact. To let Workit try again: workit breaks --set auto",
  ],
};
const WORDS: Readonly<Record<string, typeof EN>> = {
  en: EN,
  es: {
    ask: (size) => [
      `Buen momento para ordenar esta sesión (${size} tokens): /compact`,
      "Workit lo hace solo con: workit breaks --set auto",
    ],
    began: (clock, after) =>
      `La sesión quedó ordenada a las ${clock}${after ? `, después de ${after}` : ""}. Arriba sigue completa.`,
    ended: (before, summary) =>
      `Antes ${before} tokens, ahora un resumen de ${summary}. Lo que corre y lo pendiente se mantiene.`,
    first:
      "Lo hizo Workit para responder más rápido y más barato. Nunca más: workit breaks --set off",
    never: "Para que no lo haga solo: workit breaks --set ask",
    stopped: [
      "No se pudo ordenar esta sesión, dos veces seguidas: Workit ya no lo intenta aquí.",
      "Para ver por qué: /compact. Para que lo intente de nuevo: workit breaks --set auto",
    ],
  },
  pt: {
    ask: (size) => [
      `Bom momento para organizar esta sessão (${size} tokens): /compact`,
      "O Workit faz isso sozinho com: workit breaks --set auto",
    ],
    began: (clock, after) =>
      `A sessão foi organizada às ${clock}${after ? `, depois de ${after}` : ""}. Acima ela continua completa.`,
    ended: (before, summary) =>
      `Antes ${before} tokens, agora um resumo de ${summary}. O que roda e o que está pendente continua.`,
    first:
      "Foi o Workit, para responder mais rápido e mais barato. Nunca mais: workit breaks --set off",
    never: "Para não fazer sozinho: workit breaks --set ask",
    stopped: [
      "Não foi possível organizar esta sessão, duas vezes seguidas: o Workit não tenta mais aqui.",
      "Para ver o motivo: /compact. Para tentar de novo: workit breaks --set auto",
    ],
  },
};
const wordsIn = (locale: string): typeof EN => WORDS[locale.slice(0, 2)] ?? EN;

export const askLines = (tokens: number, locale: string): string[] =>
  wordsIn(locale).ask(tokens.toLocaleString(locale));

export const stoppedLines = (locale: string): string[] => wordsIn(locale).stopped;

/** They come after it: a notice that waits beside a compaction would start a model turn. */
export const breakLines = (
  {
    at,
    before,
    summary,
    piece,
    first = false,
  }: { at: number; before: number; summary: number; piece: string | null; first?: boolean },
  locale: string,
): string[] => {
  const words = wordsIn(locale);
  return [
    words.began(clockOf(new Date(at).toISOString()), piece),
    words.ended(before.toLocaleString(locale), summary.toLocaleString(locale)),
    ...(first ? [words.first] : []),
    words.never,
  ];
};
