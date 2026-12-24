// Whether two asks of an agent are one question in other words
// (docs/specs/catch-up.md). In doubt they are two: a wrong yes would melt two
// questions into one, a wrong no only shows one twice. So what is asked has to
// be the same but for how it begins, articles, "now" and forms of a word; only
// what is said around it may be more in one of them. What the person reads is
// looser (`twinsOf`): there nothing melts, it only stands together.

import type { OpenAsk } from "../needs-you";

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

/** "License: which one?", "Name — what should it be?": what the question is about stands before it. */
const LABEL = /^([^:?.!]{2,40}?)(?::| [—–-]) +(?=\S)/u;
/** Ways to ask that say nothing of what is asked. "You" stays: "can you delete it" and "can I" are two. */
const MANNER =
  /(?<!\p{L})(?:(?:do|would) you (?:want|like|prefer)(?: me to| to)?|(?:what|which)(?:'s| is)|(?:quieres|prefieres|te gustaría)(?: que)?|você (?:quer|prefere)(?: que)?)(?!\p{L})/gu;
/** An order for an answer: "give me the name" and "choose the name" want the same. */
const GIVE =
  /^(?:give|choose|pick|select|decide|tell|send|dame|dime|elige|escoge|escolha|escolhe|diga)(?: me)?(?: on)? /u;
const ASKING = new Set(
  "what which should shall would be for of please support qué cuál debería debe ser qual quais deve deveria".split(
    " ",
  ),
);
const NAMED = new Set(["called", "call", "named", "llamarse", "llame", "chamar", "chamado"]);

const POINTER = /^(?:this|that|these|those|este|esta|ese|esa|esse|essa)$/u;

/** What the agent will check changes nothing of what a labelled item asks. */
const CHECKS =
  /^(?:(?:once|when|if) you [^,]+, )?i(?:'ll| will| can) (?:then |also )?(?:check|verify|confirm)(?!\p{L})/u;

type Told = { label: boolean; asks: string[]; said: Set<string>; points: boolean };

const toldOf = (text: string): Told => {
  const flat = text
    .normalize("NFC")
    .replaceAll("’", "'")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
  const label = LABEL.exec(flat);
  const about = label ? wordsOf(label[1]) : [];
  const sentences = flat.slice(label?.[0].length ?? 0).split(/(?<=[.?!]) /u);
  const asking = sentences.filter((sentence) => sentence.endsWith("?"));
  const asked = asking.length ? asking : sentences.slice(0, 1);
  const own = asked
    .flatMap((each) =>
      wordsOf(each.replace(/^[¿¡]/u, "").replace(LEAD, "").replace(GIVE, "").replace(MANNER, " ")),
    )
    .filter((word) => !ASKING.has(word))
    .map((word) => (NAMED.has(word) ? "name" : word));
  // "This release" says what it is; "merge this" does not.
  const points = own.some((word, at) => POINTS.has(word) && !(POINTER.test(word) && own[at + 1]));
  return {
    label: about.length > 0,
    // What the label names already is not asked again, and "it" is the label's thing.
    asks: about.length
      ? [...about, ":", ...own.filter((word) => !about.includes(word) && !POINTS.has(word))]
      : own,
    said: new Set(
      sentences
        .filter((each) => !asked.includes(each) && !(about.length && CHECKS.test(each)))
        .flatMap(wordsOf),
    ),
    points: points && !about.length,
  };
};

/** An explanation may shorten; it may grow only when it says all that it said, and that was something. */
const explains = (before: ReadonlySet<string>, now: ReadonlySet<string>): boolean =>
  within(now, before) || (before.size >= LEAST && within(before, now));

/**
 * Whether an item of a list tells an open one again: the same words are asked in
 * the same order, but for the manner of asking. Any other word on one side, a
 * number, a "not", a "keep" for a "delete", one more choice, makes two.
 */
const toldAgain = (before: string, now: string): boolean => {
  const [a, b] = [toldOf(before), toldOf(now)];
  return (
    a.label === b.label &&
    !a.points &&
    !b.points &&
    a.asks.length > 1 &&
    a.asks.join(" ") === b.asks.join(" ") &&
    explains(a.said, b.said)
  );
};

/** What an item is about: what stands before its first mark, when that is short. */
const TITLE = /^(.{1,40}?)(?:[:.?](?=\s|$)|(?= [—–] ))/u;
const titleOf = (text: string): string[] =>
  wordsOf((TITLE.exec(text.normalize("NFC").replaceAll("’", "'").trim())?.[1] ?? "").toLowerCase());
/** "Color" and "colored" by their first five letters. */
const START = 5;
const akin = (a: string, b: string): boolean =>
  a === b ||
  (/^\p{L}{5,}$/u.test(a) && /^\p{L}{5,}$/u.test(b) && a.slice(0, START) === b.slice(0, START));
const names = (some: readonly string[], all: readonly string[]): boolean =>
  some.length > 0 && some.every((word) => all.some((other) => akin(word, other)));

/** Whether two items may be about one thing: told again, or one's title is in the other's. */
const twins = (a: string, b: string): boolean => {
  if (toldAgain(a, b) || toldAgain(b, a)) return true;
  const [one, two] = [titleOf(a), titleOf(b)];
  return names(one, two) || names(two, one);
};

type Listed = Pick<OpenAsk, "text" | "session" | "via" | "at" | "saidAt">;

/**
 * The open items as the rows that the person reads: those of one session that may
 * be about one thing stand together, the newest words first. Only the view is
 * loose. Each keeps its own id and closes by it, so two different questions in a
 * row are both there to read and none is lost. A guess stands alone.
 */
export const twinsOf = <T extends Listed>(open: readonly T[]): T[][] => {
  const rows: T[][] = [];
  for (const ask of open) {
    const row =
      ask.via === "text"
        ? undefined
        : rows.find((each) =>
            each.some(
              (other) =>
                other.via !== "text" &&
                other.session === ask.session &&
                twins(other.text, ask.text),
            ),
          );
    if (row) row.unshift(ask);
    else rows.push([ask]);
  }
  const said = ({ saidAt, at }: Listed): string => saidAt ?? at;
  return rows.map((row) => row.toSorted((a, b) => said(b).localeCompare(said(a))));
};
