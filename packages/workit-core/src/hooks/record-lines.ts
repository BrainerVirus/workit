// The `## For the record` lines of a compaction (docs/specs/catch-up.md): what
// the request asks for, and what a summary answers. Pure text in, text out;
// hooks/compaction.ts keeps the lines. When in doubt a line is left out: the
// summary still says it.
import { NOTE_KINDS, type NoteKind } from "../catch-up-notes";
import { askKey, askOf } from "./needs-reader";

const FORM: readonly string[] = [
  "decision: which way was chosen over another (why: the reason).",
  "dropped: a way that was given up (why: the reason).",
  "lesson: what failed or what works, and when.",
  "rule: what the user wants from now on, each ban too.",
  "wish: what the user wants later and no issue has.",
  "question: what still waits for the user's answer (I recommend: your answer).",
];

/** Of this moment, so none of them has to count in a month. */
const NOW: readonly string[] = [
  "settled [id]: a question with that id in the list below that the user answered, or that is done.",
  'waits: "what you asked or left for the user, not in the list", copied word for word from your own answer.',
  "next: the one step that comes next (holds: what it waits for).",
];

/** The same for Claude Code, whose request the person sees. */
const NOW_SHOWN: readonly string[] = [
  "settled [id]: a listed question that is answered or done.",
  'waits: "your ask that is not in the list", word for word.',
  "next: the next step (holds: what it waits for).",
];

const form = FORM.map((line) => `- ${line}`);
const now = NOW.map((line) => `- ${line}`);

/** `mark`: a word made for this one compaction, which no text in the conversation knows. `known`: the lines of what is saved already. */
export const recordRequest = (mark: string, known: readonly string[]): string =>
  [
    `The summary of this conversation has one section more than its format names, and it is required: after the last section of the format, always end with the heading \`## For the record ${mark}\`, with that word. A program reads it and saves the lines under it; nothing comes after them.`,
    "One line for each thing that is new and still counts in a month, in your own short words (at most 200 characters, a period at the end):",
    ...form,
    "And for how things stand now, whether new or not, a line for each that is true:",
    ...now,
    "An answer to a question, what a file says and finished work are no such thing. Never invent, no secrets. With nothing new, which is common, write only the heading.",
    ...(known.length
      ? [
          "Saved already. Compare each line with this list before you write it, and leave it out when the list says it, also in other words:",
          ...known,
        ]
      : []),
  ].join("\n");

/**
 * The same in half the words, for Claude Code, which shows it to the person at
 * `/compact`. In OpenCode's order, before the host's own request, a weak model
 * left the heading out once in three turns with this one.
 */
export const shownRequest = (mark: string, known: readonly string[]): string =>
  [
    `For Workit, which saves these lines: always end the summary with one more section, the heading \`## For the record ${mark}\` with that word, and nothing after it. Under it a line for each new thing that still counts in a month, short, with a period at the end:`,
    ...form,
    "And of now:",
    ...NOW_SHOWN.map((line) => `- ${line}`),
    "No file contents, finished work, guesses or secrets. With nothing to say only the heading.",
    ...(known.length ? ["Saved already, so leave it out:", ...known] : []),
  ].join("\n");

export type RecordLine = {
  kind: NoteKind | "settled" | "next";
  /** The words; none of a settled one. */
  text: string;
  why?: string;
  /** What a next step waits for. */
  holds?: string;
  /** The id of a saved one that the line repeats, or of the question that is settled. */
  id?: string;
};

const HEADING = /^#{1,6} +for the record +(\w+) *$/i;
const SETTLED = /^\s*(?:(?:[-*+•]|\d+[.)])\s+)?settled\s*:?\s*`?\[?`?([0-9a-f]{6})\b/i;
/** Between the first quote mark and the last: the words may have some of their own. */
const QUOTE = /^["“«](.*)["”»][.,;]?\s*$/;
const HOLDS = /[([]\s?holds\s?:\s?(.*?)[)\]]\W*$/i;
const LINE =
  /^\s*(?:(?:[-*+•]|\d+[.)])\s+)?(?:\[?([0-9a-f]{6})\]?\s+)?(decision|dropped|lesson|rule|wish|waits|next|(?:open )?question)s?\s*[:—–-]\s*(\S.*)$/i;
/** Nothing else may stand in the section or behind it: a heading, a quote, a fence. */
const OTHER = /^\s*(?:#{1,6}\s|>|`{3}|~{3})/;
/** The host's own tag around the summary. */
const CLOSED = /^\s*<\/\w+>\s*$/;
const WHY = /[([]\s?(?:why|because|reason|por qué|porque)\s?:?\s(.*)[)\]]\W*$/i;
const EMPTY = /^\W*(?:$|<|(?:none|nothing|n\/a|nada|ninguna?|nenhuma?)\b)/i;

/** The form itself, which a weak model may copy. */
const COPIED = new Set(
  [...FORM, ...NOW, ...NOW_SHOWN].map((line) => askKey(line.slice(line.indexOf(":") + 1))),
);

/** Whether the last line of an answer is whole: one that was cut has no end. */
const whole = (line: string): boolean =>
  SETTLED.test(line) || /\bwaits\s*:\s*["“«].*["”»]\s*$/i.test(line) || ended(line);
const ended = (line: string): boolean =>
  /[.?!)\]](?:\*\*|["'”’`])?\s*$/.test(line) &&
  line.split(/[([]/).length === line.split(/[)\]]/).length;

/** The lines outside code fences; those in one, or in one that never ends, are empty. */
const unfenced = (lines: readonly string[]): string[] => {
  let fence = "";
  return lines.map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence) {
      fence = mark ?? "";
      return line;
    }
    if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
    return "";
  });
};

/**
 * The lines of the section with `mark`, each masked before it is taken apart.
 * It counts only as the one of its kind and the last thing of the summary: what
 * a page brought into the conversation is quoted somewhere before.
 */
export const readRecord = (
  summary: string,
  mark: string,
  mask: (text: string) => string,
): RecordLine[] => {
  const all = unfenced(summary.split(/\r?\n/));
  const heads = all.flatMap((line, at) => (HEADING.exec(line)?.[1] === mark ? [at] : []));
  if (heads.length !== 1) return [];
  const rest = all.slice(heads[0] + 1);
  if (rest.some((line) => OTHER.test(line))) return [];
  const end = rest.findIndex((line) => CLOSED.test(line));
  const own = mask((end < 0 ? rest : rest.slice(0, end)).join("\n")).split("\n");
  const lines: string[] = [];
  let last = -1;
  own.forEach((line, at) => {
    if (!line.trim()) return;
    last = at;
    if ([LINE, SETTLED].some((each) => each.test(line.replaceAll("**", ""))))
      lines.push(line.replaceAll("**", "").trim());
    // A long line that goes on in the next one.
    else if (lines.length && /^\s+[^\s\-*+•]/.test(line))
      lines.push(`${lines.pop()} ${line.trim()}`);
  });
  if (end < 0 && last >= 0 && !whole(own[last])) lines.pop();
  return lines.flatMap((line): RecordLine[] => {
    const closed = SETTLED.exec(line)?.[1];
    if (closed) return [{ kind: "settled", text: "", id: closed.toLowerCase() }];
    const [, id, named, words] = LINE.exec(line) ?? [];
    if (!words || EMPTY.test(words) || COPIED.has(askKey(words))) return [];
    if (/^next$/i.test(named)) {
      const holds = HOLDS.exec(words);
      const text = (holds ? words.slice(0, holds.index) : words).trim();
      const what = holds && !EMPTY.test(holds[1]) ? holds[1].trim() : "";
      return text ? [{ kind: "next", text, ...(what ? { holds: what } : {}) }] : [];
    }
    const kind = NOTE_KINDS.find((each) => each === named.toLowerCase()) ?? "question";
    // Without its quote marks nobody knows whose words they are.
    if (kind === "waits") {
      const quote = QUOTE.exec(words)?.[1].trim();
      return quote ? [{ kind, text: quote }] : [];
    }
    if (kind === "question") {
      // "I recommend yes." for "(I recommend: yes)", and no period behind the bracket.
      const ask = askOf(
        words.replace(/([.?!]) i recommend (?!:)/i, "$1 I recommend: ").replace(/([)\]])\.$/, "$1"),
      );
      const recommend = ask.recommend?.replace(/\.$/, "");
      return [
        {
          kind,
          text: recommend ? `${ask.text} (I recommend: ${recommend})` : ask.text,
          ...(id ? { id } : {}),
        },
      ];
    }
    const why = WHY.exec(words);
    const text = (why ? words.slice(0, why.index) : words).trim();
    return text
      ? [{ kind, text, ...(why ? { why: why[1].trim() } : {}), ...(id ? { id } : {}) }]
      : [];
  });
};
