// The catch-up as data for the panel in OpenCode Desktop (`gui-experimental/`).
// It travels in the message's `metadata`, which the model does not get, beside
// the text that every other surface shows. All words are here and none in the
// panel's files: the app asks the person again after each change of those.
import { personPanel, type PersonPanel } from "@workit-dev/core/src/catch-up-person";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";

/** Raise it only for data the shipped panel cannot draw: it shows nothing for a version it does not know. */
const PANEL_VERSION = 1;

type PanelWords = Record<"close" | "theme" | "system" | "light" | "dark", string>;

const EN: PanelWords = {
  close: "Close",
  theme: "Colors of this panel",
  system: "System",
  light: "Light",
  dark: "Dark",
};
const WORDS: Readonly<Record<string, PanelWords>> = {
  es: {
    close: "Cerrar",
    theme: "Colores de este panel",
    system: "Sistema",
    light: "Claro",
    dark: "Oscuro",
  },
  pt: {
    close: "Fechar",
    theme: "Cores deste painel",
    system: "Sistema",
    light: "Claro",
    dark: "Escuro",
  },
};

export type PanelData = { workitCatchUp: PersonPanel & { version: number; words: PanelWords } };

/** What the message carries for the panel; `text` is the overview as the terminal shows it. */
export const panelData = (text: string): PanelData => ({
  workitCatchUp: {
    version: PANEL_VERSION,
    words: WORDS[configuredLocale().slice(0, 2).toLowerCase()] ?? EN,
    ...personPanel(text),
  },
});
