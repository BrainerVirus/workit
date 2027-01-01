// When the band above the prompt comes, gets small and is read anew
// (docs/specs/catch-up.md), without a `claude-code` import, so the repo's tests load
// it: hooks/register.tsx gives it the engine's calls. Every failure is silent here,
// and leaves the conversation with what it says without a band.
import { hasNews, parseBand, type BandAbsence, type BandData } from "./catch-up-view";

export type BandPort = {
  /** The variables of this plugin's command hooks. */
  env(): Promise<Record<string, string>>;
  session(): Promise<string>;
  read(file: string): Promise<string>;
  write(file: string, text: string): Promise<void>;
  /** The catch-up as of now, from the plugin's own process (src/catch-up.ts); for a band that stands there, or for the person's command. */
  ask(last: BandAbsence | null, why?: "isStanding" | "isAsked"): Promise<unknown>;
  /** A line in the conversation that the model does not get. */
  log(text: string): void;
  redraw(): void;
};
type Prompt = { origin?: { kind: string }; command?: unknown; isMeta?: boolean };
type Band = { session: string; data: BandData; isSmall: boolean };

/** Whether the person typed it, here or on their phone: no command, program, schedule or other session. */
export const typedHere = ({ origin, command, isMeta }: Prompt): boolean =>
  (origin?.kind === "composer" || origin?.kind === "bridge") && !command && !isMeta;

/** Beside core's `fileOf` (catch-up-band.ts), in the hook. */
const fileOf = async (port: BandPort, kind: "seen" | "back"): Promise<string> =>
  `${(await port.env()).CLAUDE_PLUGIN_DATA}/catch-up-${await port.session()}.${kind}.json`;

const parsed = (text: string): Partial<BandAbsence> & { text?: unknown } => {
  try {
    return (JSON.parse(text) as BandAbsence | null) ?? {};
  } catch {
    return {};
  }
};

export const createBandFlow = () => {
  let band: Band | null = null;
  /** Whether the person can see it; null as long as the host never asked for it, as in a headless run. */
  let shows: boolean | null = null;
  /** Reads end in any order: the last one that was asked for wins. */
  let asked = 0;
  let drawn = 0;

  const newest = async (port: BandPort, last: BandAbsence | null): Promise<BandData | null> =>
    parseBand(await port.ask(last).catch(() => null));

  const resize = (port: BandPort, isSmall: boolean): void => {
    if (!band || band.isSmall === isSmall) return;
    band.isSmall = isSmall;
    port.redraw();
  };

  /** A message from the phone is read there, where no band is. */
  const announce = async (port: BandPort, { origin }: Prompt): Promise<void> => {
    const said = { shows: shows && origin?.kind === "composer", at: Date.now() };
    const pid = (await port.env()).CLAUDE_PID ?? null;
    await port.write(await fileOf(port, "seen"), JSON.stringify({ ...said, pid }));
  };

  /** What the prompt hook left for the band. */
  const take = async (port: BandPort): Promise<void> => {
    const file = await fileOf(port, "back");
    const left = await port.read(file).catch(() => "");
    if (!left) return;
    // Emptied, not removed: 2.1.326 cannot remove a file.
    await port.write(file, "").catch(() => {});
    const { away, view, text } = parsed(left);
    const session = await port.session();
    const data = await newest(port, view ? { away: away ?? null, view } : null);
    band = data && hasNews(data) ? { session, data, isSmall: false } : null;
    port.redraw();
    // The hook made it one line in the conversation. Where no band says the rest (nothing
    // to draw, or out of sight by now), it stands there whole: twice rather than nowhere.
    // One by one: the host draws no line break in a line of a mod.
    if ((!band || !shows) && typeof text === "string")
      for (const line of text.split("\n")) if (line.trim()) port.log(line);
  };

  return {
    /** The host asks for the band, and the person can see it or not. */
    seen: (isVisible: boolean): void => void (shows = isVisible),
    /** What stands there; nothing in another conversation, as after `/clear`. */
    of: (session: string): Band | null => (band?.session === session ? band : null),
    resize,
    /** Before the prompt hook runs. The band made place for this message; nothing waits for the word to the hook. */
    submitted: (port: BandPort, prompt: Prompt): void => {
      if (!typedHere(prompt)) return;
      resize(port, true);
      if (shows !== null) void announce(port, prompt).catch(() => {});
    },
    /** After it ran: what it left is taken also when the band went out of sight meanwhile. */
    entered: async (port: BandPort, prompt: Prompt): Promise<void> => {
      if (shows !== null && typedHere(prompt)) await take(port).catch(() => {});
    },
    /** What was answered goes, what is new comes, of the same absence; with the setting off, all goes. */
    turnEnded: async (port: BandPort): Promise<void> => {
      const before = band;
      if (!before) return;
      const nth = ++asked;
      const answer = await port.ask(before.data.absence, "isStanding").catch(() => null);
      const isOff = (answer as { isOff?: unknown } | null)?.isOff === true;
      const data = parseBand(answer);
      if ((!data && !isOff) || band !== before || nth < drawn) return;
      drawn = nth;
      if (data && hasNews(data)) before.data = data;
      else band = null;
      port.redraw();
    },
    /** All of it, as of now: for an app that cannot show a pane as text, or as what makes the agent draw the card. */
    all: async (port: BandPort): Promise<BandData | string | { prompt: string } | null> => {
      const session = await port.session();
      const own = band?.session === session ? band.data.absence : null;
      const answer = await port.ask(own, "isAsked").catch(() => null);
      const { text, prompt } = (answer ?? {}) as { text?: unknown; prompt?: unknown };
      if (typeof prompt === "string") return { prompt };
      return typeof text === "string" ? text : parseBand(answer);
    },
  };
};
