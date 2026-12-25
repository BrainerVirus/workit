// What the person said that sounds like a rule for all that follows
// (docs/specs/catch-up.md): "from now on …", "never …". Their words are kept
// nowhere. The prompt hook writes down only which message it was; the request of
// the next compaction quotes it from the conversation, and the model, which
// knows the rest, writes the line that is saved.
import fs from "node:fs";
import path from "node:path";
import { quoted } from "../needs-you";
import { textsOf, transcriptTail, type TranscriptRow } from "./needs-quotes";
import { personSession, typedByPerson, type PersonSession } from "./person-seen";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { ownWords } from "./skill-nudge";

/** Said outright of all that follows. */
const LASTS =
  /\b(?:from now on|going forward|always|never|ever again|every time|each time|by default|i (?:ban|hate|forbid)|banned|forbidden)\b|(?<!\p{L})(?:de ahora en adelante|a partir de (?:ahora|agora)|de agora em diante|siempre|sempre|nunca|jam[áa]s|jamais|por defecto|por padrão|prohib\p{L}*|proib\p{L}*)(?!\p{L})/iu;
/** An order that may be for one moment; the model tells. */
const ORDER =
  /\b(?:must(?: not|n['’]?t)?|(?:can ?not|can['’]?t|should(?: not|n['’]?t)) be|needs? to be|do(?: not|n['’]?t) (?:use|add|put|say|write|post|publish|create|commit|push|merge|touch|include|repeat|ask|call|mention)|i (?:need|have) to (?:approve|see|review)|before you (?:post|publish|push|merge|send))\b|(?<!\p{L})(?:deben?|debes|no (?:uses|pongas|agregues|publiques|escribas|repitas|incluyas)|não (?:use|coloque|publique|escreva|repita)|tiene[ns]? que ser)(?!\p{L})/iu;
/** A complaint or a story: "it never works", "you always asked me". */
const STORY =
  /\b(?:it|this|that|which|he|she|they|i|there)(?:['’]s| is| has| have| was)? (?:always|never)\b|\b(?:always|never) (?:did|was|were|had|got|came|worked|happened|asked|said|seen|been|ran)\b/i;
const LONGEST = 400;
/** So many are quoted, of so many letters. */
const MOST = 8;
const LETTERS = 160;

/** The sentences of a typed message that sound like a rule. Quoted lines and pasted texts are not theirs. */
export const rulesIn = (prompt: string): string[] =>
  ownWords(prompt)
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .flatMap((line) => line.split(/(?<=[.?!])\s+/))
    .map((sentence) => sentence.trim())
    .filter(
      (sentence) =>
        sentence.length > 12 &&
        sentence.length <= LONGEST &&
        !/\?\W*$/.test(sentence) &&
        (LASTS.test(sentence) || ORDER.test(sentence)) &&
        !STORY.test(sentence),
    );

/** The lines that ask for these, each once: first those said of all that follows, of both kinds the newest. */
export const ruleRequest = (
  prompts: readonly string[],
  mask: (text: string) => string,
): string[] => {
  const found = [...new Set(prompts.flatMap(rulesIn))].toReversed();
  const all = [
    ...found.filter((rule) => LASTS.test(rule)),
    ...found.filter((rule) => !LASTS.test(rule)),
  ]
    .slice(0, MOST)
    .map((rule) => quoted(mask(rule)));
  return all.length
    ? [
        "The user said these. For each that still holds for later work and is not saved, a `rule:` line; none for what was meant for one moment:",
        ...all.map((rule) => {
          const letters = Array.from(rule);
          return `"${letters.length > LETTERS ? `${letters.slice(0, LETTERS - 1).join("")}…` : rule}"`;
        }),
      ]
    : [];
};

/** A message of the conversation, as the host has it. */
export type Said = { id: string; text: string };

/** So many messages are remembered; a compaction takes the older ones out of the conversation. */
const REMEMBERED = 60;
const rulesFile = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.rules`;

const remembered = (file: string): string[] => {
  try {
    const ids: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
};

/** The person typed `prompt`: which message it is, when it may hold a rule. */
export const noteRule = (input: HookInput, prompt: string, message: string | undefined): void => {
  try {
    const at = message !== undefined && rulesIn(prompt).length ? personSession(input) : null;
    if (!at || message === undefined) return;
    const file = rulesFile(input, at);
    const ids = remembered(file);
    if (ids.includes(message)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([...ids, message].slice(-REMEMBERED)));
  } catch {
    // Fail open: the model still has the conversation.
  }
};

/** Marks of a row that Claude Code wrote itself: a hook's or a skill's text, the summary of a compaction, a tool's result. */
const SYNTHETIC = [
  "isMeta",
  "isCompactSummary",
  "isVisibleInTranscriptOnly",
  "sourceToolUseID",
  "toolUseResult",
] as const;
/** A command, its output or a reminder, not a text; a pasted one comes with the words around it. */
const TAGGED = /^\s*<(?!pasted_content[\s>])[a-z][\w-]*[\s>]/;

/**
 * What the person typed in a row of Claude Code's transcript. `origin` says who
 * sent it (2.1.358: "human", "peer", "task-notification"); an older version has
 * none, and a program's own message has none but a `promptSource`.
 */
const typedIn = (row: TranscriptRow): string[] => {
  const { origin, promptSource, content } = row;
  const kind = (origin as { kind?: unknown } | null | undefined)?.kind;
  if (SYNTHETIC.some((mark) => row[mark])) return [];
  if (kind === undefined ? promptSource !== undefined : kind !== "human") return [];
  return (typeof content === "string" ? [content] : textsOf(content)).filter(
    (text) => !TAGGED.test(text),
  );
};

/** What the person typed, by Claude Code's own transcript. */
const typedInTranscript = (input: HookInput, file: string): string[] =>
  transcriptTail(file, "user")
    .flatMap(typedIn)
    .filter((text) => typedByPerson(input, text));

/** The lines of a compaction's request on what sounds like a rule; `said`: the user messages that the host is about to sum up. */
export const rulesToKeep = (
  input: HookInput,
  at: PersonSession,
  said: readonly Said[],
  mask: (text: string) => string,
): string[] => {
  try {
    const ids = new Set(remembered(rulesFile(input, at)));
    const typed =
      input.host === "claude_code" && input.transcriptPath
        ? typedInTranscript(input, input.transcriptPath)
        : said.flatMap(({ id, text }) => (ids.has(id) ? [text] : []));
    return ruleRequest(typed, mask);
  } catch {
    return [];
  }
};
