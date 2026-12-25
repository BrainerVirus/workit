// The catch-up as data for the panel in OpenCode Desktop (`gui-experimental/`).
// It travels in the message's `metadata`, which the model does not get, beside
// the text that every other surface shows. All words come from here or from the
// core and none from the panel's files: the app asks the person again after each
// change of those. The panel asks back through an RPC: for what is open now,
// when the person wants it, and for the newest of what it shows when a turn ended.
import { readCatchUp } from "@workit-dev/core/src/catch-up";
import { runningChecks } from "@workit-dev/core/src/catch-up-checks";
import {
  personTabs,
  type PersonRequest,
  type PersonTabs,
} from "@workit-dev/core/src/catch-up-tabs";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";
import type { Overview } from "@workit-dev/core/hooks";

/** Raise it only for data the shipped panel cannot draw: it shows nothing for a version it does not know. */
const PANEL_VERSION = 2;

const EN = {
  small: "Make small",
  open: "Open",
  pause: "Stop here",
  resume: "Go on",
  reply: "Reply",
  takeBack: "Take back",
  settled: "Already answered elsewhere",
  held: "In your message. To take it back, remove its card there",
  elsewhere: "In your message in another window",
  copy: "Copy",
  comment: "Add an optional comment…",
  attach: "Add to the message",
  mine: "My reply",
};
type PanelWords = typeof EN;
const WORDS: Readonly<Record<string, PanelWords>> = {
  es: {
    small: "Hacer más pequeño",
    open: "Abrir",
    pause: "Detener aquí",
    resume: "Continuar",
    reply: "Responder",
    takeBack: "Quitar",
    settled: "Ya se respondió en otra parte",
    held: "Está en tu mensaje. Para quitarlo, saca allí su tarjeta",
    elsewhere: "Está en tu mensaje en otra ventana",
    copy: "Copiar",
    comment: "Agrega un comentario opcional…",
    attach: "Agregar al mensaje",
    mine: "Mi respuesta",
  },
  pt: {
    small: "Deixar menor",
    open: "Abrir",
    pause: "Parar aqui",
    resume: "Continuar",
    reply: "Responder",
    takeBack: "Retirar",
    settled: "Já foi respondido em outro lugar",
    held: "Está na sua mensagem. Para retirar, remova o cartão lá",
    elsewhere: "Está na sua mensagem em outra janela",
    copy: "Copiar",
    comment: "Adicione um comentário opcional…",
    attach: "Adicionar à mensagem",
    mine: "Minha resposta",
  },
};

/** Where a quote comes from: on its card, and for the model. */
const ORIGIN = { from: "Workit", source: "the Workit catch-up" };

export type PanelData = {
  workitCatchUp: PersonTabs & { version: number; words: PanelWords & typeof ORIGIN };
};

type Shown = Pick<Overview, "state" | "locale"> & {
  /** What the person asked for, once there is a list of it (issue #1367): its tab comes with it. */
  requests?: readonly PersonRequest[];
};

/** What the message carries for the panel; undefined when that would be too much. */
export const panelData = (
  root: string,
  { state, locale, requests }: Shown,
): PanelData | undefined => {
  const tabs = personTabs(root, state, { locale, requests });
  if (!tabs) return undefined;
  const words = { ...(WORDS[locale.toLowerCase().split(/[-_]/u)[0]] ?? EN), ...ORIGIN };
  return { workitCatchUp: { version: PANEL_VERSION, words, ...tabs } };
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

type Away = NonNullable<Overview["state"]["away"]>;

/** What the panels of this repository show, and what the window part asks about them. */
export const createPanels = (root: string) => {
  /** The absence that each session's panel tells of; null: it was asked for without one. */
  const shown = new Map<string, { away: Away | null; view: Overview["state"]["view"] }>();
  return {
    /** The message with it was sent. */
    sent: (sessionID: string, { state: { away, view } }: Pick<Overview, "state">): void =>
      void shown.set(sessionID, { away, view }),
    /**
     * `left`: the newest of the one that is there, with what is new since the same
     * absence; otherwise, and when none is known here, all of now. Empty when it cannot be told.
     */
    answer: (input: unknown): PanelData | Record<string, never> => {
      const { sessionID, left } = input as { sessionID: string; left?: boolean };
      const last = left ? shown.get(sessionID) : undefined;
      const read = readCatchUp(root, {
        session: last?.view === "repository" ? null : sessionID,
        here: sessionID,
        env: process.env,
        running: runningChecks,
        ...(last?.away ? { left: Date.parse(last.away.from) } : {}),
      });
      if (!read.ok) return {};
      const state = last ? { ...read.value, away: last.away } : read.value;
      if (!last) shown.set(sessionID, { away: state.away, view: state.view });
      return panelData(root, { state, locale: configuredLocale() }) ?? {};
    },
  };
};
