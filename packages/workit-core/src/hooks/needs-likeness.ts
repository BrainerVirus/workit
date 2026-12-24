// Whether two asks of an agent are one question in other words
// (docs/specs/catch-up.md). In doubt they are two: a wrong yes would melt two
// questions into one, a wrong no only shows one twice. So what is asked has to
// be the same but for how it begins, articles, "now" and forms of a word; only
// what is said around it may be more in one of them.

/** "Should I merge", "ok to merge" and "merge" ask the same. */
const LEAD =
  /^(?:(?:please|por favor|ok to|okay to|is it ok(?:ay)? to|do you want me to|would you like me to|(?:should|shall|can|could|may) (?:i|we)|puedo|podemos|debo|debemos|posso|devo|devemos)\s+)+/u;
/** As soon as the thing itself is ready, and not later than something else: now. What passes review is a fix, said or not. */
const AT_ONCE =
  /(?:\bfix )?\bas soon as (?:it|this|that|they)(?:'s| is| are| has| have| was)? (?:pass(?:es|ed)?(?: the)? \p{L}+|ready|done|green|merged|approved|reviewed)(?![\p{L}\p{N}])/gu;
const AHEAD = /\bwithout waiting for\b/gu;
const QUIET = new Set("a the an now el la los las lo un una os as um uma ahora agora".split(" "));
/** What begins so only explains: "It's shared, …". Any other sentence is a part of the question. */
const EXPLAINS =
  /^(?:it(?:'s)?|this|that|these|those|they|there|the|i|you|es|está|esto|eso|el|la|los|las|isso|isto|é|está) /u;
/** Such a word turns or narrows the question, wherever it stands. */
const TURNS =
  /(?<!\p{L})(?:if|unless|until|when|once|only|all|not|never|except|but|without|before|after|later|instead|also|too|then|también|además|também|\p{L}+n't|si|salvo|solo|sólo|cuando|hasta|sin|antes|después|luego|nunca|pero|no|se|só|quando|até|sem|depois|não|mas|exceto)(?!\p{L})/u;
/** The question says of something else what it is about. */
const POINTS = new Set(
  "it it's this that them these those one ones both esto eso este ese esta esa ello isso isto esse essa ele ela".split(
    " ",
  ),
);

const stemOf = (word: string): string => {
  if (POINTS.has(word) || !/^\p{L}{4,}$/u.test(word)) return word;
  return word.replace(/(?<!s)s$/u, "");
};

const wordsOf = (sentence: string): string[] =>
  sentence.split(" ").flatMap((raw) => {
    const word = raw.replace(/^[¿¡"'“‘«`([]+/u, "").replace(/[.,;:!?"'”’»`)\]…]+$/u, "");
    return /^[—–-]?$/u.test(word) || QUIET.has(word) ? [] : [stemOf(word)];
  });

/** What an ask asks, word by word, and what it says around that. */
const partsOf = (text: string): { asks: string[]; said: Set<string> } => {
  const sentences = text
    .normalize("NFC")
    .replaceAll("’", "'")
    // "Plan A" names something.
    .replace(/(?<=\S\s)A(?=[\s.,;:!?)]|$)/gu, "a_")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
    .replace(AT_ONCE, "now")
    .replace(AHEAD, "ahead of")
    .split(/(?<=[.?!]) /u);
  const open = sentences.some((sentence) => sentence.endsWith("?"));
  const asks: string[] = [];
  const said = new Set<string>();
  sentences.forEach((sentence, at) => {
    const around =
      (open || at > 0) &&
      !sentence.endsWith("?") &&
      EXPLAINS.test(sentence) &&
      !TURNS.test(sentence);
    if (!around) asks.push(...wordsOf(sentence.replace(/^[¿¡]/u, "").replace(LEAD, "")), "/");
    else for (const word of wordsOf(sentence)) if (!POINTS.has(word)) said.add(word);
  });
  return { asks, said };
};

/** With fewer words a question does not say what it is about. */
const LEAST = 3;

const within = (some: ReadonlySet<string>, all: ReadonlySet<string>): boolean =>
  [...some].every((word) => all.has(word));

/** Whether `now` asks what `before` asked. An explanation that is new may say another place or thing. */
export const sameQuestion = (before: string, now: string): boolean => {
  const [a, b] = [partsOf(before), partsOf(now)];
  if (a.asks.join(" ") !== b.asks.join(" ") || !within(b.said, a.said)) return false;
  const alone = a.asks.length > LEAST && !a.asks.some((word) => POINTS.has(word));
  return alone || within(a.said, b.said);
};
