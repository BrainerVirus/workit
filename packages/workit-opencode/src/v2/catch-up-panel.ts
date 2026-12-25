// The catch-up as data for the panel in OpenCode Desktop (`gui-experimental/`).
// It travels in the message's `metadata`, which the model does not get, beside
// the text that every other surface shows. All words are here and none in the
// panel's files: the app asks the person again after each change of those.
// The panel asks back through an RPC: for what is open now, when the person
// wants it again, and for what is left of an open one when a turn ended.
import { readCatchUp, type CatchUp } from "@workit-dev/core/src/catch-up";
import { runningChecks } from "@workit-dev/core/src/catch-up-checks";
import { personPanel, type PersonPanel } from "@workit-dev/core/src/catch-up-person";
import { clockOf, configuredLocale, wordsFor } from "@workit-dev/core/src/catch-up-words";
import { twinsOf } from "@workit-dev/core/src/hooks/needs-likeness";
import { readAsks } from "@workit-dev/core/src/needs-you";
import type { Overview } from "@workit-dev/core/hooks";

/** Raise it only for data the shipped panel cannot draw: it shows nothing for a version it does not know. */
const PANEL_VERSION = 1;

const COMMAND = "/workit-catch-up";

/** A later word that the panel can do without keeps the version: the panel of 4.1.0 reads only `close`. */
const EN = {
  close: "Close",
  back: `Close. ${COMMAND} shows it again`,
  fold: "Make it small",
  unfold: "Show everything",
  pause: "Stop here",
  resume: "Go on",
  quote: "Quote in the message",
  comment: "Add an optional comment…",
  attach: "Add to the message",
};
type PanelWords = typeof EN;
const WORDS: Readonly<Record<string, PanelWords>> = {
  es: {
    close: "Cerrar",
    back: `Cerrar. ${COMMAND} lo muestra de nuevo`,
    fold: "Hacer más pequeño",
    unfold: "Mostrar todo",
    pause: "Detener aquí",
    resume: "Continuar",
    quote: "Citar en el mensaje",
    comment: "Agrega un comentario opcional…",
    attach: "Agregar al mensaje",
  },
  pt: {
    close: "Fechar",
    back: `Fechar. ${COMMAND} mostra de novo`,
    fold: "Deixar menor",
    unfold: "Mostrar tudo",
    pause: "Parar aqui",
    resume: "Continuar",
    quote: "Citar na mensagem",
    comment: "Adicione um comentário opcional…",
    attach: "Adicionar à mensagem",
  },
};
/** The titles of a panel that the person asked for. */
const NOW = {
  en: { at: (time: string) => `As of ${time}`, none: "Nothing waits for you, and nothing is new." },
  es: { at: (time: string) => `A las ${time}`, none: "Nada te espera y no hay nada nuevo." },
  pt: { at: (time: string) => `Às ${time}`, none: "Nada espera por você e não há nada novo." },
} as const;

const languageOf = (locale: string): string => locale.toLowerCase().split(/[-_]/u)[0];

/** Where a quote comes from: on its card, and for the model. */
const ORIGIN = { from: "Workit", source: "the Workit catch-up" };

export type PanelData = {
  workitCatchUp: PersonPanel & {
    version: number;
    words: PanelWords & typeof ORIGIN;
    /** Questions that wait for the person: while there are some, the panel outlives the next message. */
    waiting: number;
  };
};

type Item = PersonPanel["sections"][number]["items"][number];
/** The `?` of a question that may be none goes to the marks, which a quote leaves out. */
const signed = (item: Item): Item =>
  item.text.startsWith("? ")
    ? { ...item, mark: [item.mark, "?"].filter(Boolean).join(" "), text: item.text.slice(2) }
    : item;

/** What the message carries for the panel; undefined when that would be too much. */
export const panelData = ({
  state,
  locale,
}: Pick<Overview, "state" | "locale">): PanelData | undefined => {
  const panel = personPanel(state, wordsFor(locale));
  if (!panel) return undefined;
  return {
    workitCatchUp: {
      version: PANEL_VERSION,
      words: { ...(WORDS[languageOf(locale)] ?? EN), ...ORIGIN },
      waiting: twinsOf(state.needsYou).length,
      title: panel.title,
      sections: panel.sections.map(({ name, items }) => ({ name, items: items.map(signed) })),
    },
  };
};

/** Whether there is anything to tell. */
const isEmpty = (state: CatchUp): boolean =>
  [
    state.needsYou,
    state.expired,
    state.settled,
    state.done.merged,
    state.done.released,
    state.running,
    state.trouble,
    state.ready,
    state.decided,
    state.noted,
  ].every((items) => items.length === 0) &&
  state.done.commits === 0 &&
  state.next === null;

type Shown = Pick<Overview, "state" | "locale"> & { title?: string };

const ofNow = (root: string, sessionID: string, locale: string): Shown | null => {
  const read = readCatchUp(root, {
    session: sessionID,
    env: process.env,
    running: runningChecks,
  });
  if (!read.ok) return null;
  const { at } = NOW[languageOf(locale) as keyof typeof NOW] ?? NOW.en;
  return { state: read.value, locale, title: at(clockOf(read.value.now)) };
};

/** The same panel with the questions that are open by now; null when they cannot be read. */
const withOpenAsks = (root: string, sessionID: string, shown: Shown): Shown | null => {
  const asks = readAsks(root, shown.state.view === "session" ? sessionID : null);
  return asks.ok ? { ...shown, state: { ...shown.state, needsYou: asks.value.open } } : null;
};

const titled = (shown: Shown): PanelData | undefined => {
  const data = panelData(shown);
  if (!data || shown.title === undefined) return data;
  const { none } = NOW[languageOf(shown.locale) as keyof typeof NOW] ?? NOW.en;
  const own = isEmpty(shown.state) ? { title: none, sections: [] } : { title: shown.title };
  return { workitCatchUp: { ...data.workitCatchUp, ...own } };
};

export const PANEL_RPC = {
  id: "workit",
  methods: {
    catchUp: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, left: { type: "boolean" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
  },
  events: {},
} as const;

/** What the panels of this repository show, and what the window part asks about them. */
export const createPanels = (root: string) => {
  const shown = new Map<string, Shown>();
  return {
    /** The message with it was sent. */
    sent: (sessionID: string, { state, locale }: Shown): void =>
      void shown.set(sessionID, { state, locale }),
    /** `left`: what is left of the one that is open; otherwise all of now. Empty when it cannot be told. */
    answer: (input: unknown): PanelData | Record<string, never> => {
      const { sessionID, left } = input as { sessionID: string; left?: boolean };
      const last = shown.get(sessionID);
      const next = left
        ? last && withOpenAsks(root, sessionID, last)
        : ofNow(root, sessionID, configuredLocale());
      if (!next) return {};
      shown.set(sessionID, next);
      return titled(next) ?? {};
    },
  };
};
