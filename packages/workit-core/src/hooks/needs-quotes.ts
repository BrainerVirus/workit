// Whether words that a summary puts in quotes stand in the conversation
// (docs/specs/catch-up.md): only what an answer of the agent itself said can
// wait for the person. The conversation is what the host hands over, or on
// Claude Code the end of its transcript; nothing of it is kept.
import fs from "node:fs";
import { unemphasized } from "../needs-you";

/** The end of a transcript that is read. */
const TAIL = 4 * 1024 * 1024;

/** The messages of `type` at the end of Claude Code's transcript, without those of its helpers. */
export const transcriptTail = (
  file: string,
  type: "user" | "assistant",
): { content: unknown; isMeta: boolean }[] => {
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
          return row.type === type && !row.isSidechain
            ? [{ content, isMeta: row.isMeta === true }]
            : [];
        } catch {
          // The first line of the block, cut.
          return [];
        }
      });
  } finally {
    fs.closeSync(fd);
  }
};

/** The agent's own answers there. */
export const answersInTranscript = (file: string): string[] =>
  transcriptTail(file, "assistant").flatMap(({ content }) =>
    (Array.isArray(content) ? content : []).flatMap((part: { type?: unknown; text?: unknown }) =>
      part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
    ),
  );

/** Shorter words stand in nearly every text. */
const LEAST_WORDS = 3;
/** Without what a copy may lose: marks, line breaks, the kind of quote and the end. */
const bare = (text: string): string =>
  // A quoted line is somebody else's, often the person's own words.
  unemphasized(text.replace(/^\s*>.*$/gm, " ").replace(/\s+/g, " "), (inner) => inner)
    .replaceAll("`", "")
    .replace(/["'“”‘’«»‹›]/g, "'")
    .trim();

/** Whether `quote` stands word for word in one of `answers`. */
export const stands = (quote: string, answers: readonly string[]): boolean => {
  const words = bare(quote).replace(/[\s.…:;,]+$/u, "");
  return (
    words.split(" ").length >= LEAST_WORDS && answers.some((answer) => bare(answer).includes(words))
  );
};
