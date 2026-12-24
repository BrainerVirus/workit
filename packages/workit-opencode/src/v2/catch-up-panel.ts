// The catch-up as data for the panel in OpenCode Desktop (`gui-experimental/`).
// It travels in the message's `metadata`, which the model does not get, beside
// the text that every other surface shows. All words are here and none in the
// panel's files: the app asks the person again after each change of those.
import { personPanel, type PersonPanel } from "@workit-dev/core/src/catch-up-person";
import { wordsFor } from "@workit-dev/core/src/catch-up-words";
import type { Overview } from "@workit-dev/core/hooks";

/** Raise it only for data the shipped panel cannot draw: it shows nothing for a version it does not know. */
const PANEL_VERSION = 1;

/** A later word that the panel can do without keeps the version: the panel of 4.1.0 reads only `close`. */
type PanelWords = Readonly<
  Record<"close" | "fold" | "unfold" | "pause" | "resume" | "quote", string>
>;

const EN: PanelWords = {
  close: "Close",
  fold: "Make it one line",
  unfold: "Show everything",
  pause: "Stop the line",
  resume: "Let the line go on",
  quote: "Quote in the message",
};
const WORDS: Readonly<Record<string, PanelWords>> = {
  es: {
    close: "Cerrar",
    fold: "Reducir a una línea",
    unfold: "Mostrar todo",
    pause: "Detener la línea",
    resume: "Continuar la línea",
    quote: "Citar en el mensaje",
  },
  pt: {
    close: "Fechar",
    fold: "Reduzir a uma linha",
    unfold: "Mostrar tudo",
    pause: "Parar a linha",
    resume: "Continuar a linha",
    quote: "Citar na mensagem",
  },
};

/** Where a quote comes from: on its card, and for the model. */
const ORIGIN = { from: "Workit", source: "the Workit catch-up" };

export type PanelData = {
  workitCatchUp: PersonPanel & { version: number; words: PanelWords & typeof ORIGIN };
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
  const words = WORDS[locale.toLowerCase().split(/[-_]/u)[0]] ?? EN;
  const sections = panel.sections.map(({ name, items }) => ({ name, items: items.map(signed) }));
  return {
    workitCatchUp: {
      version: PANEL_VERSION,
      words: { ...words, ...ORIGIN },
      title: panel.title,
      sections,
    },
  };
};
