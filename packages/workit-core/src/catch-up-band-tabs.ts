// What the band above the prompt in Claude Code shows (docs/specs/catch-up.md): the
// tabs of the panel, for the plugin's own process. Apart from catch-up-band.ts, since
// the tabs load what no prompt hook may load.
import { readCatchUp } from "./catch-up";
import type { BandAbsence } from "./catch-up-band";
import { runningChecks } from "./catch-up-checks";
import { personTabs, type PersonTabs } from "./catch-up-tabs";
import { configuredLocale } from "./catch-up-words";

/** The mod draws no other version. */
const BAND_VERSION = 1;
const EN = { small: "Make small", open: "Open", all: "Show all", more: "{count} more" };
const WORDS: Readonly<Record<string, typeof EN>> = {
  es: { small: "Hacer más pequeño", open: "Abrir", all: "Mostrar todo", more: "{count} más" },
  pt: { small: "Deixar menor", open: "Abrir", all: "Mostrar tudo", more: "mais {count}" },
};

export type BandData = PersonTabs & {
  version: number;
  words: typeof EN;
  /** Given back to ask for the newest of the same. */
  absence: BandAbsence;
};
/**
 * What the band shows now: of the absence it told of (`last`), or, when there is none,
 * all of now. Null when it cannot be told.
 */
export const bandData = (
  cwd: string,
  session: string,
  last: BandAbsence | null,
  /** Read again for a band that stands there: by now the message that brought it answered its short-lived questions. */
  isStanding = false,
): BandData | null => {
  const read = readCatchUp(cwd, {
    session: last?.view === "repository" ? null : session,
    here: session,
    atMessage: last !== null && !isStanding,
    env: process.env,
    running: runningChecks,
    ...(last?.away ? { left: Date.parse(last.away.from) } : {}),
  });
  if (!read.ok) return null;
  const state = last ? { ...read.value, away: last.away } : read.value;
  const locale = configuredLocale();
  const tabs = personTabs(cwd, state, { locale });
  const words = WORDS[locale.toLowerCase().split(/[-_]/u)[0]] ?? EN;
  const { away, view } = state;
  return tabs && { version: BAND_VERSION, words, absence: { away, view }, ...tabs };
};
