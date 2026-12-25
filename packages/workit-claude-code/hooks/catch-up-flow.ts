// When the band above the prompt comes, gets small and is read anew
// (docs/specs/catch-up.md), without a `claude-code` import, so the repo's tests load
// it: hooks/register.tsx gives it the engine's calls. Every failure is silent here,
// and leaves the conversation with what it says without a band.
import { typedHere } from "./requests-flow";
import { hasNews, parseBand, type BandAbsence, type BandData } from "./catch-up-view";

export type BandPort = {
  /** The variables of this plugin's command hooks. */
  env(): Promise<Record<string, string>>;
  session(): Promise<string>;
  read(file: string): Promise<string>;
  write(file: string, text: string): Promise<void>;
  /** The catch-up as of now, from the plugin's own process (src/catch-up.ts). */
  ask(last: BandAbsence | null): Promise<unknown>;
  /** A line in the conversation that the model does not get. */
  log(text: string): void;
  redraw(): void;
};
type Prompt = Parameters<typeof typedHere>[0];
type Band = { session: string; data: BandData; isSmall: boolean };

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

  const newest = async (port: BandPort, last: BandAbsence | null): Promise<BandData | null> =>
    parseBand(await port.ask(last).catch(() => null));

  const resize = (port: BandPort, isSmall: boolean): void => {
    if (!band || band.isSmall === isSmall) return;
    band.isSmall = isSmall;
    port.redraw();
  };

  const announce = async (port: BandPort): Promise<void> => {
    const pid = (await port.env()).CLAUDE_PID ?? null;
    await port.write(await fileOf(port, "seen"), JSON.stringify({ shows, pid, at: Date.now() }));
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
    const data = await newest(port, away && view ? { away, view } : null);
    if (data) band = hasNews(data) ? { session, data, isSmall: false } : null;
    // One by one: the host draws no line break in a line of a mod.
    else if (typeof text === "string")
      for (const line of text.split("\n")) if (line.trim()) port.log(line);
    port.redraw();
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
      if (shows !== null) void announce(port).catch(() => {});
    },
    /** After it ran. */
    entered: async (port: BandPort, prompt: Prompt): Promise<void> => {
      if (shows && typedHere(prompt)) await take(port).catch(() => {});
    },
    /** What was answered goes, what is new comes, of the same absence. */
    turnEnded: async (port: BandPort): Promise<void> => {
      const before = band;
      if (!before) return;
      const data = await newest(port, before.data.absence);
      if (!data || band !== before) return;
      if (hasNews(data)) before.data = data;
      else band = null;
      port.redraw();
    },
    /** All of it, as of now. */
    all: async (port: BandPort): Promise<BandData | null> => {
      const session = await port.session();
      const own = band?.session === session ? band.data.absence : null;
      return newest(port, own);
    },
  };
};
