// What the band above the prompt shows of the catch-up (docs/specs/catch-up.md):
// reading the data of the plugin's own process, and which lines fit. Without a
// `claude-code` import, so the repo's tests load it.
import type { BandData } from "@workit-dev/core/src/catch-up-band-tabs";

export type { BandAbsence } from "@workit-dev/core/src/catch-up-band";
export type { BandData } from "@workit-dev/core/src/catch-up-band-tabs";
export type Tab = BandData["tabs"][number];
export type Item = Tab["items"][number];
export type Line = { head: Tab } | { item: Item };

const VERSION = 1;
/** With fewer rows it says nothing that one row does not say. */
export const MIN_ROWS = 4;
const MAX_ROWS = 14;
/** Left to the rows of other plugins. */
const FOR_OTHERS = 2;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const areTexts = (value: unknown, keys: readonly string[]): boolean =>
  isRecord(value) && keys.every((key) => typeof value[key] === "string");
const isItem = (value: unknown): boolean =>
  areTexts(value, ["id", "sign", "text"]) &&
  ["note", "meta"].every((key) => ["string", "undefined"].includes(typeof (value as never)[key]));

/** Null for another version and for anything that cannot be drawn whole. */
export const parseBand = (value: unknown): BandData | null => {
  if (!areTexts(value, ["title", "away"])) return null;
  const { version, words, absence, hosts, tabs } = value as Record<string, unknown>;
  const isWhole =
    version === VERSION &&
    areTexts(words, ["small", "open", "all", "more"]) &&
    isRecord(absence) &&
    Array.isArray(hosts) &&
    Array.isArray(tabs) &&
    tabs.every(
      (tab) =>
        areTexts(tab, ["id", "name", "count", "none"]) &&
        Array.isArray(tab.items) &&
        tab.items.every(isItem),
    );
  return isWhole ? (value as BandData) : null;
};

/** The page of an item, when it is on a host that the catch-up names. */
export const linkOf = ({ link }: Item, hosts: readonly string[]): Item["link"] =>
  areTexts(link, ["label", "url"]) && hosts.some((host) => link!.url.startsWith(host))
    ? link
    : undefined;

const isCounted = ({ sign }: Item): boolean => sign !== "none";
export const hasNews = ({ tabs }: BandData): boolean =>
  tabs.some(({ items }) => items.some(isCounted));

/** How many rows the band takes: never all that the host has, and at most half of the screen. */
export const roomOf = (maxRows: number, screen = maxRows * 2): number =>
  Math.min(MAX_ROWS, maxRows - FOR_OTHERS, Math.floor(screen / 2));

/** The lines under the title, from the first tab on, and how many items do not fit. */
export const linesIn = (tabs: readonly Tab[], rows: number): { lines: Line[]; rest: number } => {
  const all = tabs.flatMap((tab): Line[] =>
    tab.items.length ? [{ head: tab }, ...tab.items.map((item) => ({ item }))] : [],
  );
  const room = Math.max(0, rows - 1);
  if (all.length <= room) return { lines: all, rest: 0 };
  const lines = all.slice(0, Math.max(0, room - 1));
  const last = lines.at(-1);
  if (last && "head" in last) lines.pop();
  const rest = all.slice(lines.length).filter((line) => "item" in line && isCounted(line.item));
  return { lines, rest: rest.length };
};

/** The one row of the small band. */
export const smallLine = ({ away, tabs }: BandData): string =>
  [away, ...tabs.flatMap(({ name, count }) => (count ? [`${name} ${count}`] : []))].join(" · ");
