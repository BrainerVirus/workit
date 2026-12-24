// The end of a log. By itself, so that who only reads leases (a hook) loads no store.
export const TAIL_LINES = 80;
const MAX_LINE_CHARS = 400;

/** The last `lines` non-empty lines, each cut to a bounded width. */
export function tailLines(text: string, lines: number = TAIL_LINES): string[] {
  const all = text.replace(/\r\n?/gu, "\n").split("\n");
  while (all.length && !all.at(-1)?.trim()) all.pop();
  return all
    .slice(-lines)
    .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line));
}
