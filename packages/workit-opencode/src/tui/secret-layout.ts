// What the hidden field draws in a terminal of any size (docs/specs/secret-field.md).
// Every row is made here and none by the app: so the command wraps whole, scrolls
// in what is left, and the field and both answers never leave the window.
import type { SecretWords } from "@workit-dev/core/src/core/secret/words";
import { displayWidth } from "./sessions";

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `text` in rows of at most `width` cells, cut anywhere: no part of a command may be lost. */
export const wrapped = (text: string, width: number): string[] => {
  const rows = [""];
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(text.replaceAll("\t", "  "))) {
    // Measured only when it has to be: this runs for each key that is pressed.
    const cells = /^[ -~]$/u.test(segment) ? 1 : displayWidth(segment);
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
export const prose = (text: string, width: number): string[] => {
  const rows: string[] = [];
  let row = "";
  for (const word of text.split(/\s+/u)) {
    const longer = row ? `${row} ${word}` : word;
    if (displayWidth(longer) <= width) {
      row = longer;
      continue;
    }
    const isLong = displayWidth(word) > width;
    if (row && !isLong) rows.push(row);
    const parts = wrapped(isLong ? longer : word, width);
    row = parts.pop()!;
    rows.push(...parts);
  }
  return [...rows, row];
};

/** The dialog's own rim, and a row of the app above and below it. */
const RIM = 4;
/** The command keeps so many rows, whatever else has to go. */
const LEAST = 3;
const BLANKS = 4;

export const fieldRows = (
  words: SecretWords,
  {
    width,
    height,
    offset,
    typed,
    note = "",
  }: { width: number; height: number; offset: number; typed: number; note?: string },
) => {
  const part = (text: string) => prose(text, width);
  /** The agent's words: no row of them starts where a line of Workit's does. */
  const theirs = (text: string) => prose(text, width - 2).map((row) => `  ${row}`);
  // The title of a session is no word of Workit's either, and it may take a second row.
  const [asker, ...more] = prose(words.asker, width - 2);
  const command = wrapped(words.command, width - 2).map((row) => `  ${row}`);
  const field = `> ${"•".repeat(Math.min(typed, width - 3))}▏`;
  const answers = part(`Enter: ${words.run} · Esc: ${words.decline}`);
  // What went wrong stands where the folder was, so it is in view at any size.
  const place = part(note || words.place);
  const promise = part(words.promise);
  /** The line above the command, with the place in it where the command scrolls. */
  const only = (where = "") => part(words.only + where);
  const most = only(` ↑↓ ${command.length}-${command.length}/${command.length}`).length;
  const head = [
    ...part(words.title),
    asker,
    ...more.map((row) => `  ${row}`),
    ...part(words.nameLabel),
    ...theirs(words.name),
    ...part(words.whyLabel),
  ];
  const why = theirs(words.why);
  /** What is left for the reason and the command, beside the rest and the row of the field. */
  const left = height - RIM - head.length - answers.length - place.length - most - 1;
  // In a window too small for all of it the end of the reason gives way first.
  if (why.length > left - LEAST) {
    why.length = Math.max(1, left - LEAST);
    const row = Array.from(why.pop()!);
    while (displayWidth(row.join("")) >= width) row.pop();
    why.push(`${row.join("").trimEnd()}…`);
  }
  const room = left - why.length;
  // Blank rows go first, then the promise.
  const isAiry = room - promise.length - BLANKS >= Math.min(command.length, 2 * LEAST);
  const isFull = isAiry || room - promise.length >= Math.min(command.length, LEAST);
  const view = Math.min(
    command.length,
    Math.max(LEAST, room - (isFull ? promise.length : 0) - (isAiry ? BLANKS : 0)),
  );
  /** How far the command can scroll. */
  const last = command.length - view;
  const from = Math.min(Math.max(0, offset), last);
  const where = last > 0 ? ` ↑↓ ${from + 1}-${from + view}/${command.length}` : "";
  const blank = isAiry ? [""] : [];
  return {
    rows: [
      ...head,
      ...why,
      ...blank,
      ...only(where),
      ...command.slice(from, from + view),
      ...place,
      ...blank,
      field,
      ...blank,
      ...(isFull ? promise : []),
      ...blank,
      ...answers,
    ],
    last,
    view,
  };
};
