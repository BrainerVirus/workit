// When a subscription's window is nearly used up (docs/specs/next-model.md):
// how near is near, which model of `models.lead` is next, what a session keeps
// of it, and the words. A host adapter brings the readings and moves the
// session. Nothing here waits, asks a model or a provider.
import fs from "node:fs";
import path from "node:path";
import { clockOf } from "./catch-up-words";
import { exhaustionFor, shortTime } from "./core/model-fallback";
import { resolveLeadModels } from "./core/role-models";
import { personSession } from "./hooks/person-seen";
import type { HookInput } from "./hooks/protocol";
import { sessionMarkerFile } from "./hooks/session-marker";
import { replaceFile } from "./store/event-log";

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
/** With fewer tokens a compaction before the limit brings too little: 77,500 are there right after one (measured). */
const WORTH = 137_500;
/** Whatever the limits say: a session starts no second compaction by itself within this. */
const EVERY_MS = 10 * 60_000;
/** The provider keeps the cached context for five minutes; later a change of the model costs nothing extra. */
export const WARM_MS = 4 * 60_000 + 50_000;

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
  /** The model Workit put it on; the same as `home` while it goes back. */
  on?: ModelRef;
  /** What the session was on right before that; nothing on the host's default. */
  from?: ModelRef;
  /** Models that gave no answer since it left. */
  refused?: string[];
  /** The person was told. */
  told?: Limit;
  /** It was tidied up; `at`: when that began (epoch ms), absent in a file of 5.0. */
  tidied?: Limit & { at?: number };
  /** The person asked for `auto` in this session, until this limit is over (epoch ms). */
  auto?: number;
  /** Not said yet: who was sent the conversation since the session left `who`; `on` is the one that goes on, or did until the person picked another (`theirs`). */
  moved?: {
    who: string;
    reset: number;
    sent: string[];
    on: string | null;
    after: number;
    theirs?: true;
  };
  /** Lines not said yet. */
  unsaid?: string[];
};
/** It is where it belongs, or where the person put it. */
export const settled = ({ told, tidied, auto, moved, unsaid }: NextState): NextState => ({
  told,
  tidied,
  auto,
  moved,
  unsaid,
});
/** `next` is sent the conversation from now on. */
export const movedTo = (
  { moved, unsaid = [] }: NextState,
  who: string,
  reset: number,
  next: ModelRef,
): NextState["moved"] => ({
  ...(moved ?? { who, reset, after: unsaid.length }),
  sent: [...new Set([...(moved?.sent ?? []), nameOf(next)])],
  on: nameOf(next),
});
/** All named models together, as the `provider` of a limit. */
export const ALL = "*";

export const stillOpen = (limit: Limit | undefined, provider: string, now: number): boolean =>
  limit?.provider === provider && limit.reset > now;

export const worthTidying = (tokens: number): boolean => tokens > WORTH;

/** Whether to compact now for `provider`: once per limit, failed or not, and never two within ten minutes. */
export const mayTidy = (
  { tidied }: NextState,
  tokens: number,
  provider: string,
  now: number,
): boolean =>
  worthTidying(tokens) &&
  !stillOpen(tidied, provider, now) &&
  !(tidied?.at !== undefined && Math.abs(now - tidied.at) < EVERY_MS);

/** What is kept of the session, beside its marker; null outside a workspace. */
const stateFile = (input: HookInput): string | null => {
  const at = personSession(input);
  return at && `${sessionMarkerFile(input, at.session, at.store)}.next`;
};

/**
 * Nothing without a file, or with one that cannot be read: then the session is
 * where the host says. A damaged one may be of a compaction a moment ago, so it
 * counts as one that began when the file was last written.
 */
export const readNext = (input: HookInput): NextState => {
  const file = stateFile(input) ?? "";
  try {
    const state: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof state === "object" && state !== null) return state;
  } catch {
    // Missing or damaged: its time says which.
  }
  const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return at === undefined ? {} : { tidied: { provider: "", reset: 0, at } };
};

/** False when it cannot be kept: then nothing is changed, since nobody could change it back. */
export const writeNext = (input: HookInput, state: NextState): boolean => {
  try {
    const file = stateFile(input);
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // In one step: a write that is cut off leaves the state before it.
    replaceFile(file, JSON.stringify(state), false);
    return true;
  } catch {
    return false;
  }
};

const SET = "workit workspace set --global models.whenUsedUp=auto";
export const NEXT_COMMAND = "workit-next-model";
const EN = {
  askNear: (who: string, used: string, until: string, next: string) =>
    `${who} is at ${used} until ${until}. Go on with ${next} then: /${NEXT_COMMAND}`,
  askHit: (who: string, until: string, next: string) =>
    `${who} is used up until ${until}. To go on with ${next}: /${NEXT_COMMAND}`,
  /** Under both: what the yes means. */
  given: (provider: string) =>
    `${provider} then gets the whole conversation; paid per use, that costs money.`,
  always: `Workit does it by itself with: ${SET}`,
  single: (who: string, until: string) =>
    `${who} is used up, or nearly, until ${until}, and no other model is named.`,
  name: "Add one to models.lead in workspaces.json, if its provider may get the conversation.",
  /** `models.whenUsedUp: "off"`, and no other model is named. */
  off: (who: string, until: string) =>
    `${who}: limit until ${until}. Going on with another model is switched off here.`,
  all: (until: string | null) =>
    `No model of models.lead is left: used up, or no answer.${until ? ` The first is back at ${until}.` : ""}`,
  tidied: (who: string, used: string, next: string) =>
    `${who} is at ${used}: this session was tidied up. At the limit ${next} goes on.`,
  ready: (who: string, next: string) =>
    `At the limit of ${who} this session goes on with ${next} until the reset.`,
  noNeed: (who: string) =>
    `${who} is not near its limit, as far as Workit sees: no change. By hand: /models`,
  wentOn: (who: string, until: string, next: string) =>
    `${who} is used up until ${until}: now on ${next} until then, with the whole conversation.`,
  silent: (models: string) => `The whole conversation also went to ${models}, with no answer.`,
  theirs: (who: string, next: string) =>
    `${who} was used up, so ${next} got the whole conversation. Your model stays.`,
  back: (home: string) => `${home} has room again: this session is back on it.`,
};
type Words = typeof EN;
const WORDS: Readonly<Record<string, Words>> = {
  en: EN,
  es: {
    askNear: (who, used, until, next) =>
      `${who} va en ${used} hasta ${until}. Seguir después con ${next}: /${NEXT_COMMAND}`,
    askHit: (who, until, next) =>
      `${who} se agotó hasta ${until}. Para seguir con ${next}: /${NEXT_COMMAND}`,
    given: (provider) =>
      `${provider} recibe así toda la conversación; si se paga por uso, cuesta dinero.`,
    always: `Workit lo hace solo con: ${SET}`,
    single: (who, until) =>
      `${who} se agotó, o casi, hasta ${until}, y no hay otro modelo nombrado.`,
    name: "Agrega uno a models.lead en workspaces.json, si su proveedor puede recibirla.",
    off: (who, until) =>
      `${who}: límite hasta ${until}. Seguir con otro modelo está desactivado aquí.`,
    all: (until) =>
      `Ningún modelo de models.lead puede seguir.${until ? ` El primero vuelve a las ${until}.` : ""}`,
    tidied: (who, used, next) =>
      `${who} va en ${used}: la sesión quedó ordenada. En el límite sigue ${next}.`,
    ready: (who, next) =>
      `En el límite de ${who} esta sesión sigue con ${next} hasta que se renueve.`,
    noNeed: (who) =>
      `${who} no está cerca de su límite, según ve Workit: nada cambió. A mano: /models`,
    wentOn: (who, until, next) =>
      `${who} se agotó hasta ${until}: hasta entonces con ${next} y toda la conversación.`,
    silent: (models) => `Toda la conversación fue también a ${models}, sin respuesta.`,
    theirs: (who, next) =>
      `${who} se agotó: ${next} recibió toda la conversación. Queda tu modelo.`,
    back: (home) => `${home} vuelve a tener espacio: esta sesión volvió a ese modelo.`,
  },
  pt: {
    askNear: (who, used, until, next) =>
      `${who} está em ${used} até ${until}. Depois seguir com ${next}: /${NEXT_COMMAND}`,
    askHit: (who, until, next) =>
      `${who} se esgotou até ${until}. Para continuar com ${next}: /${NEXT_COMMAND}`,
    given: (provider) =>
      `${provider} recebe então a conversa inteira; se é pago por uso, custa dinheiro.`,
    always: `O Workit faz isso sozinho com: ${SET}`,
    single: (who, until) =>
      `${who} se esgotou, ou quase, até ${until}, e não há outro modelo indicado.`,
    name: "Adicione um a models.lead em workspaces.json, se o provedor dele pode recebê-la.",
    off: (who, until) =>
      `${who}: limite até ${until}. Continuar com outro modelo está desativado aqui.`,
    all: (until) =>
      `Nenhum modelo de models.lead pode continuar.${until ? ` O primeiro volta às ${until}.` : ""}`,
    tidied: (who, used, next) =>
      `${who} está em ${used}: a sessão foi organizada. No limite continua ${next}.`,
    ready: (who, next) =>
      `No limite de ${who} esta sessão continua com ${next} até ele se renovar.`,
    noNeed: (who) =>
      `${who} não está perto do limite, pelo que Workit vê: nada mudou. À mão: /models`,
    wentOn: (who, until, next) =>
      `${who} se esgotou até ${until}: até lá com ${next} e a conversa inteira.`,
    silent: (models) => `A conversa inteira também foi para ${models}, sem resposta.`,
    theirs: (who, next) =>
      `${who} se esgotou: ${next} recebeu a conversa inteira. Fica o seu modelo.`,
    back: (home) => `${home} tem espaço de novo: esta sessão voltou para ele.`,
  },
};

/** The clock today, else the day too. */
const until = (at: number): string => {
  const day = new Date(at).toDateString() === new Date().toDateString();
  const iso = new Date(at).toISOString();
  return day ? clockOf(iso) : shortTime(iso);
};
const percent = ({ used }: Reading): string => `${Math.round(used * 100)}%`;

/** `provider/model`, and `provider` alone, as the host shows it; the id where it says nothing. */
type HostNames = ReadonlyMap<string, string>;

/**
 * Lines for the person alone, each a message of its own: OpenCode Desktop draws
 * one row for a message and cuts what does not fit. So a line has at most some 90
 * letters, what matters first, and one step has one line; only a question has more.
 */
export const nextLines = (locale: string, names: HostNames) => {
  const words = WORDS[locale.slice(0, 2)] ?? EN;
  const plainName = (name: string): string => names.get(name) ?? name.slice(name.indexOf("/") + 1);
  /** With its provider when `other`, in the same line, has the same name. */
  const shown = (name: string, other?: string): string =>
    other !== undefined && other !== name && plainName(other) === plainName(name)
      ? `${plainName(name)} (${name.slice(0, name.indexOf("/"))})`
      : plainName(name);
  const given = ({ providerID }: ModelRef): string =>
    words.given(names.get(providerID) ?? providerID);
  /** The two of a line that names both. */
  const both = (one: string, other: string) => [shown(one, other), shown(other, one)] as const;
  return {
    askNear: (model: ModelRef, reading: Reading, next: ModelRef): string[] => {
      const [who, to] = both(nameOf(model), nameOf(next));
      return [
        words.askNear(who, percent(reading), until(reading.resetsAt), to),
        given(next),
        words.always,
      ];
    },
    askHit: (model: ModelRef, reset: number, next: ModelRef): string[] => {
      const [who, to] = both(nameOf(model), nameOf(next));
      return [words.askHit(who, until(reset), to), given(next), words.always];
    },
    none: (model: ModelRef, reset: number, { others, free }: Next, off = false): string[] => {
      if (others) return [words.all(free === null ? null : until(free))];
      if (off) return [words.off(shown(nameOf(model)), until(reset))];
      return [words.single(shown(nameOf(model)), until(reset)), words.name];
    },
    tidied: (model: ModelRef, reading: Reading, next: ModelRef): string => {
      const [who, to] = both(nameOf(model), nameOf(next));
      return words.tidied(who, percent(reading), to);
    },
    ready: (model: ModelRef, next: ModelRef): string =>
      words.ready(...both(nameOf(model), nameOf(next))),
    noNeed: (model: ModelRef): string => words.noNeed(shown(nameOf(model))),
    /** All that was not said yet, in its order: every model that was sent the conversation by name. */
    unsaid: ({ moved, unsaid = [] }: NextState): string[] => {
      if (!moved) return unsaid;
      const { who, reset, sent, on, after, theirs } = moved;
      const silent = sent.filter((one) => one !== on);
      const [from, to] = both(who, on ?? who);
      return unsaid.toSpliced(
        after,
        0,
        ...(on ? [theirs ? words.theirs(from, to) : words.wentOn(from, until(reset), to)] : []),
        ...(silent.length ? [words.silent(silent.map((one) => shown(one)).join(", "))] : []),
      );
    },
    back: (home: ModelRef): string => words.back(shown(nameOf(home))),
    /** One to the other. */
    change: (from: ModelRef, to: ModelRef): string =>
      `Workit: ${both(nameOf(from), nameOf(to)).join(" → ")}`,
  };
};
