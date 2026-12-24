// The `## For the record` lines of a compaction (docs/specs/catch-up.md): what
// the request asks for, and what a summary answers. Pure text in, text out;
// hooks/compaction.ts keeps the lines. When in doubt a line is left out: the
// summary still says it.
import { NOTE_KINDS, type NoteKind } from "../catch-up-notes";
import { askKey, askOf } from "./needs-reader";

const FORM: readonly string[] = [
  "decision: which way was chosen over another (why: the reason).",
  "lesson: what failed or what works, and when.",
  "rule: what the user wants from now on.",
  "wish: what the user wants later and no issue has.",
  "question: what still waits for the user's answer (I recommend: your answer).",
];

/** `known`: the lines of what is saved already. */
export const recordRequest = (known: readonly string[]): string =>
  [
    "The summary of this conversation has one section more than its format names, and it is required: after the last section of the format, always end with the heading `## For the record`. A program reads it and saves the lines under it.",
    "One line for each thing that is new and still counts in a month, in your own short words (at most 200 characters, a period at the end):",
    ...FORM.map((line) => `- ${line}`),
    "An answer to a question, what a file says and finished work are no such thing. Never invent, no secrets. With nothing new, which is common, write only the heading.",
    ...(known.length
      ? [
          "Saved already. Compare each line with this list before you write it, and leave it out when the list says it, also in other words:",
          ...known,
        ]
      : []),
  ].join("\n");

export type RecordLine = {
  kind: NoteKind | "question";
  text: string;
  why?: string;
  recommend?: string;
  /** The id of a saved one that the line repeats. */
  id?: string;
};

const HEADING = /^\s{0,3}(?:#{1,6}\s*|\*\*)?for the record\W*$/i;
const LINE =
  /^\s*(?:(?:[-*+•]|\d+[.)])\s+)?(?:\[?([0-9a-f]{6})\]?\s+)?(decision|lesson|rule|wish|(?:open )?question)s?\s*[:—–-]\s*(\S.*)$/i;
/** What ends the section: the next heading, the host's own tag, a fence. */
const END = /^\s{0,3}(?:#{1,6}\s|<\/|```|~~~)/;
const WHY = /[([]\s?(?:why|because|reason|por qué|porque)\s?:?\s(.*)[)\]]\W*$/i;
const EMPTY = /^\W*(?:$|<|(?:none|nothing|n\/a|nada|ninguna?|nenhuma?)\b)/i;

/** The form itself, which a weak model may copy. */
const COPIED = new Set(FORM.map((line) => askKey(line.slice(line.indexOf(":") + 1))));

/** Whether the last line of an answer is whole: one that was cut has no end. */
const whole = (line: string): boolean =>
  /[.?!)\]](?:\*\*|["'”’`])?\s*$/.test(line) &&
  line.split(/[([]/).length === line.split(/[)\]]/).length;

/** The lines under the last such heading of `summary`, each masked before it is taken apart. */
export const readRecord = (summary: string, mask: (text: string) => string): RecordLine[] => {
  const all = summary.split(/\r?\n/);
  const from = all.findLastIndex((line) => HEADING.test(line)) + 1;
  if (!from) return [];
  const rest = all.slice(from);
  const end = rest.findIndex((line) => END.test(line));
  const own = mask((end < 0 ? rest : rest.slice(0, end)).join("\n")).split("\n");
  const lines: string[] = [];
  let last = -1;
  own.forEach((line, at) => {
    if (!line.trim()) return;
    last = at;
    if (LINE.test(line.replaceAll("**", ""))) lines.push(line.replaceAll("**", "").trim());
    // A long line that goes on in the next one.
    else if (lines.length && /^\s+[^\s\-*+•]/.test(line))
      lines.push(`${lines.pop()} ${line.trim()}`);
  });
  if (end < 0 && last >= 0 && !whole(own[last])) lines.pop();
  return lines.flatMap((line): RecordLine[] => {
    const [, id, named, words] = LINE.exec(line) ?? [];
    if (!words || EMPTY.test(words) || COPIED.has(askKey(words))) return [];
    const kind = NOTE_KINDS.find((each) => each === named.toLowerCase()) ?? "question";
    if (kind === "question") {
      // "I recommend yes." for "(I recommend: yes)", and no period behind the bracket.
      const ask = askOf(
        words.replace(/([.?!]) i recommend (?!:)/i, "$1 I recommend: ").replace(/([)\]])\.$/, "$1"),
      );
      const recommend = ask.recommend?.replace(/\.$/, "");
      return [{ kind, text: ask.text, ...(recommend ? { recommend } : {}), ...(id ? { id } : {}) }];
    }
    const why = WHY.exec(words);
    const text = (why ? words.slice(0, why.index) : words).trim();
    return text
      ? [{ kind, text, ...(why ? { why: why[1].trim() } : {}), ...(id ? { id } : {}) }]
      : [];
  });
};
