// The catch-up as OpenCode Desktop draws it above the message box (docs/specs/catch-up.md): the
// same words as in the conversation, in their parts, since the window part has none of its own.
import type { CatchUp } from "./catch-up";
import {
  absenceOf,
  askedPersonLines,
  dueDay,
  leftOutRow,
  needsLabel,
  plain,
  type PersonLine,
} from "./catch-up-person";
import { timeOf, type Words } from "./catch-up-words";
import { quoteOf, type OpenAsk } from "./needs-you";

const HOUR_MS = 3_600_000;

type CardAsk = {
  /** The question, with its code and links in Markdown. */
  text: string;
  /** The recommendation and what else the agent said of it; empty without any. */
  advice: string;
  /** What the message box gets. */
  quote: string;
};
export type CatchUpCard = {
  name: string;
  close: string;
  quote: string;
  /** What stands in the empty comment box of a question, and the name of its tick. */
  comment: string;
  add: string;
  title: string;
  /** Beside the title while the card is folded. */
  line: string;
  /** "Away 5 h", or empty. */
  away: string;
  asks: CardAsk[];
  rows: PersonLine[];
};

/** A picture would be fetched from wherever the agent's words say. */
export const noPictures = (text: string): string => text.replaceAll(/!+\[/gu, "[");

const cardAsk = ({ text, recommend, piece, due }: OpenAsk, words: Words): CardAsk => {
  const advice = recommend ? words.recommend(recommend) : "";
  return {
    text: noPictures(text),
    advice: noPictures(
      [
        advice,
        ...(piece ? [words.blocks(plain(piece, 40))] : []),
        ...(due ? [words.due(dueDay(due))] : []),
      ]
        .filter(Boolean)
        .join(" · "),
    ),
    quote: quoteOf(text, advice),
  };
};

/** A line without a label goes on with the row above it, unless it stands at the edge. */
const rowsOf = (lines: readonly PersonLine[]): PersonLine[] => {
  const rows: PersonLine[] = [];
  for (const { label, text } of lines) {
    const last = rows.at(-1);
    if (label || !last || /^\S/u.test(text)) rows.push({ label, text: text.trim() });
    // A label may have nothing beside it in the text: here its first entry stands there.
    else last.text = [last.text, text.trim()].filter(Boolean).join("\n");
  }
  return rows;
};

/** What is done in one text: it is the longest part and the least read. */
const running = (text: string): string =>
  text
    .replace(" (+)", "")
    .split("\n")
    .map((line) => line.replace(/^\+\s+/u, "").replaceAll(/\s+/gu, " "))
    .join("; ");

const headOf = (state: CatchUp, words: Words): Omit<CatchUpCard, "rows"> => {
  const { away, needsYou } = state;
  const gone = away ? Date.parse(away.to) - Date.parse(away.from) : 0;
  const [first] = needsYou;
  const base = {
    name: words.card.name,
    close: words.card.close,
    quote: words.card.quote,
    comment: words.card.comment,
    add: words.card.add,
    asks: needsYou.map((ask) => cardAsk(ask, words)),
  };
  if (!first && away) {
    const title = words.away(timeOf(gone, words));
    const { line } = absenceOf(state, words)!;
    return { ...base, title, line: line.slice(title.length).trim(), away: "" };
  }
  const whole = gone >= HOUR_MS ? Math.floor(gone / HOUR_MS) * HOUR_MS : gone;
  return {
    ...base,
    title: needsLabel(state, words),
    line: first ? plain(first.text, Number.POSITIVE_INFINITY) : words.nothing,
    away: away ? `${words.awayRow} ${timeOf(whole, words)}` : "",
  };
};

/** All of it, as the command puts it into the conversation. */
export const cardOf = (state: CatchUp, words: Words): CatchUpCard => {
  const lines = askedPersonLines(state, words, state.needsYou.length);
  return {
    ...headOf(state, words),
    // Each question has one line, and so has what stands there without any.
    rows: rowsOf(lines.slice(Math.max(1, state.needsYou.length))).map(({ label, text }) => ({
      label,
      text: label === words.labels.done ? running(text) : text,
    })),
  };
};

/** Only what the session itself asks, or left out of its list (`ownLines`). */
export const ownCard = (state: CatchUp, words: Words): CatchUpCard => ({
  ...headOf(state, words),
  rows: leftOutRow(state, words).map((text) => ({ label: "", text })),
});
