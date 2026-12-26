// What the hidden field draws in a terminal of any size (docs/specs/secret-field.md).
// Every row is made here and none by the app: so the command wraps whole, scrolls
// in what is left, and the field and both answers never leave the window.
import { displayWidth } from "./sessions";

export type FieldWords = Record<
  "name" | "asker" | "why" | "only" | "place" | "promise" | "decline" | "run",
  string
> & { command: string[] };

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Places to break a line, for the app's window only: here they would take a cell. */
const BREAKS = /\u200B/gu;

/** `text` in rows of at most `width` cells, cut anywhere: no part of a command may be lost. */
export const wrapped = (text: string, width: number): string[] => {
  const rows = [""];
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(text.replace(BREAKS, "").replaceAll("\t", "  "))) {
    const cells = displayWidth(segment);
    if (used + cells > width) {
      rows.push("");
      used = 0;
    }
    rows[rows.length - 1] += segment;
    used += cells;
  }
  return rows;
};

/** Prose breaks between words, and within one only where it is longer than a row. */
const prose = (text: string, width: number): string[] => {
  const rows: string[] = [];
  let row = "";
  for (const word of text.replace(BREAKS, "").split(/\s+/u)) {
    const longer = row ? `${row} ${word}` : word;
    if (displayWidth(longer) <= width) {
      row = longer;
      continue;
    }
    const long = displayWidth(word) > width;
    if (row && !long) rows.push(row);
    const parts = wrapped(long ? longer : word, width);
    row = parts.pop()!;
    rows.push(...parts);
  }
  return [...rows, row];
};

/** The dialog's own rim, and a row of the app above and below it. */
const RIM = 4;
/** The command keeps so many rows, whatever else has to go. */
const LEAST = 3;

export type FieldRows = {
  rows: string[];
  /** How far the command can scroll. */
  last: number;
  /** The rows of it in view. */
  view: number;
};

export const fieldRows = (
  words: FieldWords,
  {
    width,
    height,
    offset,
    typed,
  }: { width: number; height: number; offset: number; typed: number },
): FieldRows => {
  const part = (text: string) => prose(text, width);
  const command = words.command
    .flatMap((line) => wrapped(line, width - 2))
    .map((row) => `  ${row}`);
  const head = [...part(words.name), ...part(words.asker), ...part(words.why)];
  const dots = Math.min(typed, width - 3);
  const foot = [`> ${"•".repeat(dots)}▏`, ...part(`Enter: ${words.run} · Esc: ${words.decline}`)];
  const place = part(words.place);
  const promise = part(words.promise);
  const room = height - RIM - head.length - foot.length - place.length - 1;
  // Blank rows go first, then the promise.
  const blanks = 4;
  const airy = room - promise.length - blanks >= Math.min(command.length, 2 * LEAST);
  const full = airy || room - promise.length >= Math.min(command.length, LEAST);
  const view = Math.min(
    command.length,
    Math.max(LEAST, room - (full ? promise.length : 0) - (airy ? blanks : 0)),
  );
  const last = command.length - view;
  const from = Math.min(Math.max(0, offset), last);
  const where = last > 0 ? ` ↑↓ ${from + 1}-${from + view}/${command.length}` : "";
  const blank = airy ? [""] : [];
  const only = part(words.only.replace(/ \([^)]*\)(?=:$)/u, "") + where);
  return {
    rows: [
      ...head,
      ...blank,
      ...only,
      ...command.slice(from, from + view),
      ...place,
      ...blank,
      ...foot.slice(0, 1),
      ...blank,
      ...(full ? promise : []),
      ...blank,
      ...foot.slice(1),
    ],
    last,
    view,
  };
};
