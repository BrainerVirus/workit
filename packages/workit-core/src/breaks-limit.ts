// When a subscription's window is nearly used up (docs/specs/smart-breaks.md,
// "Before a usage limit"): how near is near, which model of `models.lead` is
// next, what a session keeps of it, and the words. A host adapter brings the
// readings and moves the session. Nothing here waits, asks a model or a provider.
import fs from "node:fs";
import path from "node:path";
import { sessionStateFile } from "./breaks";
import { clockOf } from "./catch-up-words";
import { exhaustionFor, shortTime } from "./core/model-fallback";
import { resolveLeadModels } from "./core/role-models";
import type { HookInput } from "./hooks/protocol";

/** A model as OpenCode names it. */
export type ModelRef = { providerID: string; id: string; variant?: string };

/** How much of one window of a subscription is used. */
export type Reading = {
  window: "5h" | "day" | "week" | "month" | null;
  /** 0 to 1. */
  used: number;
  /** Epoch ms. */
  resetsAt: number;
};

/** Room for one compaction and its answer: a hundredth of a week is far more than one of five hours. */
const NEAR = 0.9;
const NEAR_LONG = 0.97;

/** The window that is nearly used up, the one that lasts longest first; null when none is. */
export const nearing = (readings: readonly Reading[], now: number): Reading | null =>
  readings
    .filter(
      ({ window, used, resetsAt }) =>
        resetsAt > now && used >= (window === "week" || window === "month" ? NEAR_LONG : NEAR),
    )
    .toSorted((a, b) => b.resetsAt - a.resetsAt)[0] ?? null;

/** Without the variant that stands for none. */
export const plainRef = ({ providerID, id, variant }: ModelRef): ModelRef => ({
  providerID,
  id,
  ...(variant && variant !== "default" ? { variant } : {}),
});
export const nameOf = ({ providerID, id }: ModelRef): string => `${providerID}/${id}`;
export const sameModel = (one: ModelRef, other: ModelRef): boolean => nameOf(one) === nameOf(other);
/** The same model with the same variant. */
export const sameChoice = (one: ModelRef, other: ModelRef): boolean =>
  sameModel(one, other) && plainRef(one).variant === plainRef(other).variant;

/** `provider/model`, with `#variant` or the effort; null for a name OpenCode does not take. */
const refOf = (model: string, effort: string | null): ModelRef | null => {
  const [, providerID, id, variant] = /^([^\s/#]+)\/([^\s#]+)(?:#(\S+))?$/u.exec(model) ?? [];
  return id ? plainRef({ providerID, id, variant: variant ?? effort ?? undefined }) : null;
};

export type Next = {
  /** The first model of `models.lead` that has room, or null. */
  next: ModelRef | null;
  /** How many others `models.lead` names, without those of a spent provider. */
  others: number;
  /** When the first of all named ones is free again (epoch ms); null when none says. */
  free: number | null;
};

/** Only models that the person named: never one that merely exists. */
export const nextLead = (
  cwd: string,
  current: ModelRef,
  /** Whether the host has the model now. */
  has: (model: ModelRef) => boolean,
  /** `refused`: those that did not answer. `spent`: a provider that is about to have no room. */
  { refused = [], spent = null }: { refused?: readonly string[]; spent?: string | null } = {},
  now: Date = new Date(),
): Next => {
  const named = resolveLeadModels(cwd, "opencode").flatMap(
    ({ model, effort }) => refOf(model, effort) ?? [],
  );
  const others = named.filter((one) => !sameModel(one, current) && one.providerID !== spent);
  const until = (one: ModelRef) => exhaustionFor(nameOf(one), "opencode", now)?.until;
  const resets = [current, ...named].flatMap((one) => until(one) ?? []).map((at) => Date.parse(at));
  return {
    next: others.find((one) => !refused.includes(nameOf(one)) && has(one) && !until(one)) ?? null,
    others: others.length,
    free: resets.length ? Math.min(...resets) : null,
  };
};

/** A limit that was dealt with; it counts until its reset. */
type Limit = { provider: string; reset: number };
/** What a session keeps, so that a restart changes nothing. */
export type NextState = {
  /** The model it left, to come back to. */
  home?: ModelRef;
  /** The model Workit put it on. */
  on?: ModelRef;
  /** Models that gave no answer since it left. */
  refused?: string[];
  /** The person was told. */
  told?: Limit;
  /** It was tidied up. */
  tidied?: Limit;
};
/** All named models together, as the `provider` of a limit. */
export const ALL = "*";

export const stillOpen = (limit: Limit | undefined, provider: string, now: number): boolean =>
  limit?.provider === provider && limit.reset > now;

/** Nothing without a file, or with one that cannot be read: then the session is where the host says. */
export const readNext = (input: HookInput): NextState => {
  try {
    const state: unknown = JSON.parse(
      fs.readFileSync(sessionStateFile(input, "next") ?? "", "utf8"),
    );
    return typeof state === "object" && state !== null ? state : {};
  } catch {
    return {};
  }
};

/** False when it cannot be kept: then nothing is changed, since nobody could change it back. */
export const writeNext = (input: HookInput, state: NextState): boolean => {
  try {
    const file = sessionStateFile(input, "next");
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
};

const SET = "workit workspace set --global models.whenUsedUp=auto";
type Window = Reading["window"];

const EN = {
  windows: { "5h": "5-hour window", day: "day", week: "week", month: "month" },
  limit: "limit",
  askNear: (who: string, used: string, until: string, next: string) =>
    `Workit: ${who} has used ${used} (until ${until}). Type /compact while it still answers, then go on with ${next} (/models). Workit does both from now on after: ${SET}`,
  askHit: (who: string, until: string, next: string) =>
    `Workit: ${who} is used up until ${until}. Go on with ${next} (/models). Workit does that by itself from now on after: ${SET}`,
  single: (who: string, until: string) =>
    `Workit: ${who} is used up, or nearly, until ${until}, and models.lead names no other model to go on with. Name a second one there, in workspaces.json.`,
  all: (until: string | null) =>
    `Workit: no model of models.lead can go on now: each is used up or gives no answer.${until ? ` The first is free again at ${until}.` : ""}`,
  tidied: (who: string, used: string, next: string) =>
    `Workit: ${who} has used ${used}, so this session was tidied up while it still could. When it is used up, the session goes on with ${next}.`,
  wentOn: (who: string, until: string, next: string) =>
    `Workit: ${who} is used up until ${until}. This session went on with ${next}, and comes back after that in a pause.`,
  back: (home: string) => `Workit: ${home} has room again. This session is back on it.`,
};
type Words = typeof EN;
const WORDS: Readonly<Record<string, Words>> = {
  en: EN,
  es: {
    windows: { "5h": "su ventana de 5 horas", day: "su día", week: "su semana", month: "su mes" },
    limit: "su límite",
    askNear: (who, used, until, next) =>
      `Workit: ${who} ya usó ${used} (hasta ${until}). Escribe /compact mientras todavía responde y sigue con ${next} (/models). Para que Workit haga las dos cosas desde ahora: ${SET}`,
    askHit: (who, until, next) =>
      `Workit: ${who} se agotó hasta ${until}. Sigue con ${next} (/models). Para que Workit lo haga por su cuenta desde ahora: ${SET}`,
    single: (who, until) =>
      `Workit: ${who} se agotó, o casi, hasta ${until}, y models.lead no nombra otro modelo con el que seguir. Agrega un segundo ahí, en workspaces.json.`,
    all: (until) =>
      `Workit: ningún modelo de models.lead puede seguir ahora: todos están agotados o no responden.${until ? ` El primero vuelve a estar libre a las ${until}.` : ""}`,
    tidied: (who, used, next) =>
      `Workit: ${who} ya usó ${used}, así que ordenó esta sesión mientras todavía se podía. Cuando se agote, la sesión sigue con ${next}.`,
    wentOn: (who, until, next) =>
      `Workit: ${who} se agotó hasta ${until}. Esta sesión siguió con ${next} y vuelve después, en una pausa.`,
    back: (home) => `Workit: ${home} vuelve a tener espacio. Esta sesión volvió a ese modelo.`,
  },
  pt: {
    windows: {
      "5h": "sua janela de 5 horas",
      day: "seu dia",
      week: "sua semana",
      month: "seu mês",
    },
    limit: "seu limite",
    askNear: (who, used, until, next) =>
      `Workit: ${who} já usou ${used} (até ${until}). Digite /compact enquanto ele ainda responde e continue com ${next} (/models). Para o Workit fazer as duas coisas a partir de agora: ${SET}`,
    askHit: (who, until, next) =>
      `Workit: ${who} se esgotou até ${until}. Continue com ${next} (/models). Para o Workit fazer isso sozinho a partir de agora: ${SET}`,
    single: (who, until) =>
      `Workit: ${who} se esgotou, ou quase, até ${until}, e models.lead não indica outro modelo para continuar. Adicione um segundo ali, em workspaces.json.`,
    all: (until) =>
      `Workit: nenhum modelo de models.lead pode continuar agora: todos se esgotaram ou não respondem.${until ? ` O primeiro fica livre de novo às ${until}.` : ""}`,
    tidied: (who, used, next) =>
      `Workit: ${who} já usou ${used}, então organizou esta sessão enquanto ainda dava. Quando se esgotar, a sessão continua com ${next}.`,
    wentOn: (who, until, next) =>
      `Workit: ${who} se esgotou até ${until}. Esta sessão continuou com ${next} e volta depois, em uma pausa.`,
    back: (home) => `Workit: ${home} tem espaço de novo. Esta sessão voltou para ele.`,
  },
};
const wordsIn = (locale: string): Words => WORDS[locale.slice(0, 2)] ?? EN;

/** The clock today, else the day too. */
const until = (at: number): string => {
  const day = new Date(at).toDateString() === new Date().toDateString();
  const iso = new Date(at).toISOString();
  return day ? clockOf(iso) : shortTime(iso);
};
const share = (words: Words, { used, window }: { used: number; window: Window }, of: string) =>
  `${Math.round(used * 100)}% ${of} ${window ? words.windows[window] : words.limit}`;
const OF: Readonly<Record<string, string>> = { es: "de", pt: "de" };
const usedText = (reading: Reading, locale: string): string =>
  share(wordsIn(locale), reading, OF[locale.slice(0, 2)] ?? "of its");

/** One line each, for the person alone. */
export const nextLines = (locale: string) => {
  const words = wordsIn(locale);
  return {
    askNear: (who: string, reading: Reading, next: ModelRef) =>
      words.askNear(who, usedText(reading, locale), until(reading.resetsAt), nameOf(next)),
    askHit: (who: string, reset: number, next: ModelRef) =>
      words.askHit(who, until(reset), nameOf(next)),
    none: (who: string, reset: number, { others, free }: Next) =>
      others ? words.all(free === null ? null : until(free)) : words.single(who, until(reset)),
    tidied: (who: string, reading: Reading, next: ModelRef) =>
      words.tidied(who, usedText(reading, locale), nameOf(next)),
    wentOn: (who: string, reset: number, next: ModelRef) =>
      words.wentOn(who, until(reset), nameOf(next)),
    back: (home: ModelRef) => words.back(nameOf(home)),
  };
};
