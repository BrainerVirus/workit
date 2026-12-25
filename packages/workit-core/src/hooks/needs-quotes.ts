// Whether words that a summary puts in quotes stand in the conversation
// (docs/specs/catch-up.md): only what an answer of the agent itself said can
// wait for the person. The conversation is what the host hands over, or on
// Claude Code the end of its transcript; nothing of it is kept.
import fs from "node:fs";
import { redactProse } from "../forge/redact";
import { NOT } from "./needs-likeness";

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
/** What stands for a masked secret or address. */
const MASK = /\[(?:REDACTED|e-mail)\]/;

/** What a copy may change: case, Markdown marks, the kind of quotation mark and dash, spaces. */
const bare = (text: string): string =>
  text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[*_~`#]+/g, "")
    .replace(/["“”„‘’«»‹›]/g, "'")
    .replace(/\s*[—–-]+\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim();

const ITEM = /^\s*(?:[-*+•]|\d+[.)])\s+/;
/** The sentences of an answer, each on its line. An item goes with the line that leads to it: "Do not:" turns it. */
const sentencesOf = (answer: string): string => {
  let lead = "";
  return answer
    .split(/\n(?=\s*(?:\n|[-*+•]\s|\d+[.)]\s|>))|(?<=^\s*>.*)\n/m)
    .flatMap((block) => {
      // A quoted line is somebody else's, often the person's own words.
      if (!block.trim() || /^\s*>/.test(block)) return [];
      if (!ITEM.test(block)) lead = /:[\s*_]*$/.test(block) ? block : "";
      const words = bare(block.replace(ITEM, "")).replace(/(?<=[.?!]) /g, "\n");
      return ITEM.test(block) && NOT.test(bare(lead)) ? `${bare(lead)} ${words}` : words;
    })
    .join("\n");
};

const isLetter = (letter: string | undefined): boolean =>
  letter !== undefined && /[\p{L}\p{N}]/u.test(letter);

/**
 * Tells of a quote whether it stands word for word in one of `answers`, which are
 * read once for all quotes. A part does not count when the rest of its sentence
 * has a "not": "delete the records" is not what "do not delete the records" says.
 * A quote comes masked, so then the answers are masked too.
 */
export const quotesIn = (answers: readonly string[]): ((quote: string) => boolean) => {
  const textOf = (mask: (text: string) => string): string =>
    answers.map((answer) => sentencesOf(mask(answer))).join("\n");
  let [plain, masked]: (string | undefined)[] = [];
  return (quote) => {
    const said = MASK.test(quote)
      ? (masked ??= textOf(redactProse))
      : (plain ??= textOf((text) => text));
    const words = bare(quote)
      .replace(/(?<=[.?!]) /g, "\n")
      .replace(/[\s.…]+$/, "");
    if (words.split(/\s/).length < LEAST_WORDS) return false;
    for (let at = said.indexOf(words); at >= 0; at = said.indexOf(words, at + 1)) {
      const to = at + words.length;
      if (isLetter(said[at - 1]) || isLetter(said[to])) continue;
      const end = said.indexOf("\n", to);
      const rest = `${said.slice(said.lastIndexOf("\n", at) + 1, at)} ${said.slice(to, end < 0 ? undefined : end)}`;
      if (!NOT.test(rest)) return true;
    }
    return false;
  };
};
