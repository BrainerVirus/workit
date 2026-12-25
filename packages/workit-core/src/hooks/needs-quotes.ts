// Whether words that a summary puts in quotes stand in the conversation
// (docs/specs/catch-up.md): only what an answer of the agent itself said can
// wait for the person. The conversation is what the host hands over, or on
// Claude Code the end of its transcript; nothing of it is kept.
import fs from "node:fs";
import { redactProse } from "../forge/redact";

/** The end of a transcript that is read. */
const TAIL = 4 * 1024 * 1024;

export type TranscriptRow = Record<string, unknown> & { content: unknown };

/** The messages of `type` at the end of Claude Code's transcript, without those of its helpers. */
export const transcriptTail = (file: string, type: "user" | "assistant"): TranscriptRow[] => {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const block = Buffer.alloc(Math.min(size, TAIL));
    fs.readSync(fd, block, 0, block.length, size - block.length);
    return block
      .toString("utf8")
      .split("\n")
      .flatMap((line) => {
        if (!line.includes(`"type":"${type}"`)) return [];
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          const content = (row.message as { content?: unknown } | undefined)?.content;
          return row.type === type && !row.isSidechain ? [{ ...row, content }] : [];
        } catch {
          // The first line of the block, cut.
          return [];
        }
      });
  } finally {
    fs.closeSync(fd);
  }
};

/** The texts of a message's content, whatever else it has. */
export const textsOf = (content: unknown): string[] =>
  (Array.isArray(content) ? content : []).flatMap((part: { type?: unknown; text?: unknown }) =>
    part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
  );

/** The agent's own answers there. */
export const answersInTranscript = (file: string): string[] =>
  transcriptTail(file, "assistant").flatMap(({ content }) => textsOf(content));

/** Shorter words stand in nearly every text. */
const LEAST_WORDS = 3;
/** So many in a row are the agent's own, though a quote goes on in other words. */
const LEAST_RUN = 8;
/** What stands for a masked secret or address. */
const MASK = /\[(?:REDACTED|e-mail)\]/;
const WORD = /[\p{L}\p{N}]+/gu;

/** The words alone, without what a copy may change: case, marks, dashes, the kind of quote and line breaks. */
const bare = (text: string): string =>
  ` ${text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

/**
 * Finds of a quote what stands word for word in one of `answers`: all of it, or
 * else its longest run of at least eight words; null for less. The answers are
 * read once for all quotes. A quote comes masked, so then they are masked too.
 */
export const quotesIn = (answers: readonly string[]): ((quote: string) => string | null) => {
  // A quoted line is somebody else's, often the person's own words.
  const own = (answer: string): string => answer.replace(/^\s*>.*$/gm, " ");
  const textOf = (mask: (text: string) => string): string =>
    answers.map((answer) => bare(mask(own(answer)))).join("\n");
  let [plain, masked]: (string | undefined)[] = [];
  return (quote) => {
    const said = MASK.test(quote)
      ? (masked ??= textOf(redactProse))
      : (plain ??= textOf((text) => text));
    const normal = quote.normalize("NFC");
    const words = [...normal.matchAll(WORD)];
    if (words.length < LEAST_WORDS) return null;
    if (said.includes(bare(normal))) return normal;
    const keys = words.map(([word]) => word.toLowerCase());
    let best = { from: 0, to: 0 };
    for (let from = 0; from + LEAST_RUN <= keys.length; from++) {
      let to = from + Math.max(LEAST_RUN, best.to - best.from + 1);
      while (to <= keys.length && said.includes(` ${keys.slice(from, to).join(" ")} `)) {
        best = { from, to };
        to += 1;
      }
    }
    if (!best.to) return null;
    const last = words[best.to - 1];
    return normal.slice(words[best.from].index, last.index + last[0].length);
  };
};
