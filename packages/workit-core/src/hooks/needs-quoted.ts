// Whether a message of the person answers an open item by a quote
// (docs/specs/catch-up.md, "A quote that answers"). Pure: words in, items out.
// A wrong "answered" loses a question and a wrong "not sure" loses nothing, so
// what is sure is narrow: the item is a question, the quote has its own words or
// one of its lettered choices, and what follows the quote says yes, no or a
// choice. Measured on 206 real quotes of answers that asked something.

import { readable, type OpenAsk } from "../needs-you";
import { isRecord } from "./hosts/fields";
import { askKey, readList } from "./needs-reader";
import { ownWords } from "./skill-nudge";

/** What the person quoted, and what they wrote right below it. */
export type Quote = { text: string; words: string };

/** `isAnswer`: beyond doubt. Else only the person's words are shown. */
export type Quoted<T> = { ask: T; words: string; isAnswer: boolean };

/** Words alone, in one line: marks, bullets and line breaks differ between an answer and its quote. */
const flat = (text: string): string =>
  readable(text.normalize("NFC").replaceAll("’", "'"))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim();
const within = (part: string, whole: string): boolean => ` ${whole} `.includes(` ${part} `);

/** What the app says was quoted from somewhere else than the conversation: a file, a terminal. */
const fromElsewhere = (metadata: unknown): string[] =>
  (isRecord(metadata) && Array.isArray(metadata.comments) ? metadata.comments : [])
    .filter(isRecord)
    .flatMap(({ type, source, text }) =>
      type === "quote" && source && typeof text === "string" ? [flat(text)] : [],
    );

/** The quotes of a message, in its own text: not in a code block, nor in what was pasted. */
export const quotesIn = (prompt: string, metadata?: unknown): Quote[] => {
  const found: { text: string[]; words: string[] }[] = [];
  let isCode = false;
  let isQuote = false;
  for (const line of ownWords(prompt).split(/\r?\n/)) {
    if (/^\s*(?:`{3}|~{3})/.test(line)) isCode = !isCode;
    const quote = isCode ? null : /^ {0,3}> ?(.*)$/.exec(line);
    if (quote && !isQuote) found.push({ text: [], words: [] });
    isQuote = quote !== null;
    if (quote) found.at(-1)?.text.push(quote[1]);
    else found.at(-1)?.words.push(line);
  }
  const others = fromElsewhere(metadata);
  return found
    .map(({ text, words }) => ({ text: text.join("\n").trim(), words: words.join("\n").trim() }))
    .filter(({ text }) => flat(text) && !others.some((other) => other.includes(flat(text))));
};

/** Of a question or its recommendation so many words are its own; fewer may stand anywhere. */
const LEAST = 4;

/** The quote has the item's words, or a good part of them. */
const hasWordsOf = (quote: string, { text, recommend }: OpenAsk): boolean => {
  // A long one was cut where it is kept.
  const own = flat(text.replace(/…$/u, ""));
  const counts = (words: string): boolean => words.split(" ").length >= LEAST;
  return (
    (counts(own) && within(own, quote)) ||
    quote === own ||
    (counts(quote) && [own, flat(recommend ?? "")].some((words) => within(quote, words)))
  );
};

/** "- **A:** …", "B) …", "Option C — …": a line that says what a lettered choice means. */
const CHOICE_LINE = /^\W*(?:(?:option|opción|opção) )?([A-Z])\b\W*(?:[:.)—–]|- )/u;
/** The letters that a question offers: "A or B?", "a, b or c?", "A (the bench), B (the board) or a mix?". */
const lettersOf = (text: string): Set<string> => {
  const alone: string[] = text.match(/(?<![\p{L}\p{N}'’])[A-Z](?![\p{L}\p{N}'’])/gu) ?? [];
  if (alone.includes("A") && alone.includes("B")) return new Set(alone);
  const row = /(?<![\p{L}\p{N}])[a-z](?:, ?[a-z])*,? (?:or|o|u|ou) [a-z](?![\p{L}\p{N}])/iu.exec(
    text,
  )?.[0];
  return new Set(row?.toUpperCase().match(/(?<!\p{L})[A-Z](?!\p{L})/gu) ?? []);
};
/** "V2" or "M1", where the question has it: a name that no sentence begins with by chance. */
const namesChoice = (said: string, question: string): boolean => {
  const [first] = said.split(" ");
  return /^(?=.*\d)(?=.*\p{L})/u.test(first) && within(first, question);
};
/** "Remove them", "draft it": the question's own verb, and nothing but what it is about. */
const echoes = (said: string, question: string): boolean => {
  const [verb, ...rest] = said.split(" ");
  return (
    verb.length > 2 &&
    rest.length > 0 &&
    rest.length < 3 &&
    within(verb, question) &&
    rest.every((word) =>
      /^(?:it|them|this|that|both|all|please|lo|la|los|las|esto|eso|isso|isto)$/u.test(word),
    )
  );
};

/** Says yes or no at its start. */
const SAYS =
  /^(?:please |pls )?(?:yes|yeah|yea|yep|yup|sure|ok|okay|no|nope|agreed?|i (?:fully |totally |also )?(?:agree|accept|approve)|do (?:it|that)|go (?:ahead|for it|with (?:it|that|your))|as you (?:say|said|recommend)|sounds good|sí|dale|vale|hazlo|de acuerdo|(?:lo )?acepto|estoy de acuerdo|como (?:dices|recomiendas)|sim|pode|aceito|concordo|de acordo|como você (?:diz|disse|recomenda))(?![\p{L}\p{N}'])/u;
/** Yes and nothing else, also to several. */
const PLAIN_YES =
  /^(?:yes|yeah|yep|sure|ok|okay|sí|vale|dale|sim|agreed|i agree)(?: (?:please|to (?:all|both)|a todo|a todas|a tudo|a todas elas|with (?:all|both)))?$/u;
/** Any of these leaves it open, or leaves it to the person: then nobody can be sure. */
const OPEN =
  /(?<![\p{L}\p{N}'])(?:later|wait|hold on|not (?:now|yet|sure)|no (?:idea|clue)|(?:do not|don't|dont) know|depends?|unless|only if|maybe|perhaps|first|before|why|what|which|how|show me|tell me|let me|explain|i(?:'ll| will| am going to|'m going to)|después|despues|luego|más tarde|mas tarde|espera|todavía|aún no|no (?:lo )?s[eé]|depende|quizás?|tal vez|primero|antes|por ?qu[eé]|qué|cuál|cómo|mu[eé]strame|yo lo|lo har[eé]|voy a|depois|mais tarde|espere|ainda não|não sei|talvez|primeiro|por ?qu[eê]|qual|como assim|mostre|vou|farei)(?![\p{L}\p{N}'])/u;
/** Two things to choose from: a bare yes says which only where one is recommended. */
const EITHER = /(?<!\p{L})(?:or|o|ou|which|qué|cuál|qual|quais)(?!\p{L})/iu;

/** "b", "op a", "option B, …": the letter that the words choose. */
const chosen = (words: string): string | null =>
  /^(?:(?:op|opt|option|opción|opção|the|la|a opção) )?([A-Za-z])(?=$|\s*[.,;:!)]|\s+(?:please|por favor|as you say)$)/u
    .exec(words.trim())?.[1]
    .toUpperCase() ?? null;

/** Whether `words` answer `ask` beyond doubt; `line`: a line of one of its choices was quoted. */
const answersIt = (ask: OpenAsk, words: string, line: boolean, isAlone: boolean): boolean => {
  if (!/[?？]/u.test(ask.text) || /[?？]/u.test(words)) return false;
  const said = flat(words);
  if (OPEN.test(said)) return false;
  // Several were quoted at once: only a plain yes is about all of them.
  if (!isAlone) return PLAIN_YES.test(said) && ask.recommend !== undefined;
  const letter = chosen(words);
  if (letter && lettersOf(ask.text).has(letter)) return true;
  if (namesChoice(said, flat(ask.text)) || echoes(said, flat(ask.text))) return true;
  // "No" to a line of one choice does not say which of the others.
  if (line) return SAYS.test(said) && !/^(?:please |pls )?(?:no|nope)\b/u.test(said);
  return SAYS.test(said) && (ask.recommend !== undefined || !EITHER.test(ask.text));
};

/**
 * What the quotes of a message are about, among the `open` items of its session.
 * `answers`: what the agent wrote, newest first, read only for a line of a choice:
 * it counts where the answer that asked has it, and asked nothing else.
 */
export const quotedAsks = <T extends OpenAsk>(
  quotes: readonly Quote[],
  open: readonly T[],
  answers: readonly string[] = [],
): Quoted<T>[] => {
  const found = new Map<string, Quoted<T>>();
  const add = (asks: readonly T[], words: string, line: boolean): void => {
    for (const ask of asks) {
      const isAnswer = answersIt(ask, words, line, asks.length === 1);
      // Quoted twice, the two may say two things.
      const before = found.get(ask.item);
      found.set(ask.item, {
        ask,
        words: before ? `${before.words}\n${words}` : words,
        isAnswer: before ? before.isAnswer && isAnswer : isAnswer,
      });
    }
  };
  for (const { text, words } of quotes) {
    if (!words) continue;
    const quote = flat(text);
    const own = open.filter((ask) => hasWordsOf(quote, ask));
    if (own.length) {
      add(own, words, false);
      continue;
    }
    const letter = CHOICE_LINE.exec(text)?.[1];
    if (!letter || text.includes("\n")) continue;
    const offered = open.filter((ask) => lettersOf(ask.text).has(letter));
    const asking = offered.filter((ask) =>
      answers.some((answer) => {
        if (!within(quote, flat(answer))) return false;
        const asks = readList(answer)?.asks ?? [];
        return (
          asks.some((each) => askKey(each.text) === askKey(ask.text)) &&
          asks.filter((each) => lettersOf(each.text).has(letter)).length === 1
        );
      }),
    );
    if (asking.length === 1) add(asking, words, true);
  }
  return [...found.values()];
};

/** Whether a quote may be a line of a choice, for which the answer that asked has to be read. */
export const quotesChoice = (quotes: readonly Quote[]): boolean =>
  quotes.some(({ text, words }) => words !== "" && CHOICE_LINE.test(text));

/** Whether the letters that `text` offers are some that `ask` offers: "Which one, A or B?". */
export const sameLetters = (text: string, ask: string): boolean => {
  const own = lettersOf(ask);
  return [...lettersOf(text)].some((letter) => own.has(letter));
};
