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
  wordsOf(
    (TITLE.exec(text.normalize("NFC").replaceAll("’", "'").trim())?.[1] ?? "")
      .toLowerCase()
      // "The colored-output behavior" names colored output.
      .replaceAll(/(?<=\p{L})-(?=\p{L})/gu, " "),
  );
/** "Color" and "colored" by their first five letters. */
const START = 5;
const akin = (a: string, b: string): boolean =>
  a === b ||
  (/^\p{L}{5,}$/u.test(a) && /^\p{L}{5,}$/u.test(b) && a.slice(0, START) === b.slice(0, START));
const names = (some: readonly string[], all: readonly string[]): boolean =>
  some.length > 0 && some.every((word) => all.some((other) => akin(word, other)));

const again = (a: string, b: string): boolean => toldAgain(a, b) || toldAgain(b, a);

/** What a mask left of a secret says nothing. */
const MASKED = /\[(?:redacted|e-mail)\]/giu;
/** The words of the question itself: what stands before its last colon only leads to it ("One thing for slide 2: do you …?"). */
const coreOf = (text: string): Set<string> => {
  const { asks } = toldOf(text.replace(MASKED, " ").replace(/^[^?]*:\s+(?=[^?:]*\?)/su, ""));
  const own = new Set(asks.filter((word) => word !== ":" && !POINTS.has(word) && word !== "you"));
  return own.size >= LEAST ? own : new Set();
};
const allOf = (text: string): Set<string> => {
  const flat = text.normalize("NFC").replaceAll("’", "'").toLowerCase().replace(/\s+/gu, " ");
  return new Set(wordsOf(flat).map((word) => (NAMED.has(word) ? "name" : word)));
};

/** Whether `all` asks what `some` asks, with all of its words and maybe more. */
const covers = (all: string, some: string): boolean => {
  const core = coreOf(some);
  return again(all, some) || (core.size > 0 && within(core, allOf(all)));
};

/** Whether two items may be about one thing: told again, one has all words of the other's question, or one's title is in the other's. */
const twins = (a: string, b: string): boolean => {
  if (covers(a, b) || covers(b, a)) return true;
  const [one, two] = [titleOf(a), titleOf(b)];
  return names(one, two) || names(two, one);
};

const UNIT =
  /^(?:%|percent|por ?ciento|[kmgt]i?b|ms|s|m|h|d|sec(?:ond)?s?|min(?:ute)?s?|hours?|days?|weeks?|months?|years?|segundos?|minutos?|horas?|d[ií]as?|semanas?|mes(?:es)?|m[eê]s|años?|anos?|times|veces|vezes)$/u;
const COUNT =
  /^(?:two|three|four|five|six|seven|eight|nine|ten|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|dois|duas|três|quatro|sete|oito|nove|dez)$/u;
/** Numbers and versions, each with its unit. */
const numbersIn = (words: readonly string[]): string[] =>
  words.flatMap((word, at) =>
    /\d/u.test(word) || COUNT.test(word)
      ? [
          `${word.replace(/^v(?=\d)/u, "")}${UNIT.test(words[at + 1] ?? "") ? ` ${words[at + 1]}` : ""}`,
        ]
      : [],
  );
const codeIn = (text: string): string[] =>
  [...text.matchAll(/`([^`]+)`/gu)].map(([, name]) => name);

const NOT =
  /(?<!\p{L})(?:not|no|never|cannot|\p{L}+n't|without|nunca|jamás|sin|não|nao|sem|jamais)(?!\p{L})/u;
/** "Yes or no?" turns nothing. */
const EITHER =
  /(?<!\p{L})(?:(?:yes|sí|si|sim) ?(?:\/|or|o|ou) ?(?:no|não)|(?:whether )?or not)(?!\p{L})/gu;
/** One word of a pair in one question and the other in the other: they ask for opposite things. */
const OPPOSITES = [
  ["above|over|arriba|encima|acima", "below|under|abajo|debajo|abaixo"],
  ["before|antes", "after|después|despues|depois"],
  ["with|con|com", "without|sin|sem"],
  [
    "keep\\p{L}*|kept|mant(?:en|ien|ém|er)\\p{L}*|conserv\\p{L}*",
    "delet\\p{L}*|remov\\p{L}*|drop\\p{L}*|discard\\p{L}*|borr\\p{L}*|elimin\\p{L}*|quit\\p{L}*|apag\\p{L}*|exclu\\p{L}*",
  ],
  ["add\\p{L}*|añad\\p{L}*|agreg\\p{L}*|adicion\\p{L}*", "remov\\p{L}*|quit\\p{L}*"],
  [
    "enabl\\p{L}*|activ\\p{L}*|habilit\\p{L}*",
    "disabl\\p{L}*|desactiv\\p{L}*|deshabilit\\p{L}*|desabilit\\p{L}*",
  ],
  [
    "allow\\p{L}*|permit\\p{L}*",
    "den(?:y|ied)|block\\p{L}*|forbid\\p{L}*|prohib\\p{L}*|bloque\\p{L}*|proib\\p{L}*",
  ],
  ["start\\p{L}*", "stop\\p{L}*"],
  ["more|más|mais", "less|fewer|menos"],
  ["min(?:imum)?|mínim[oa]", "max(?:imum)?|máxim[oa]"],
  ["public|públic[oa]", "private|privad[oa]"],
].map((pair) => pair.map((words) => new RegExp(`(?<!\\p{L})(?:${words})(?!\\p{L})`, "u")));

const other = (a: readonly string[], b: readonly string[]): boolean =>
  a.length > 0 &&
  b.length > 0 &&
  !(within(new Set(a), new Set(b)) && within(new Set(b), new Set(a)));

/** What is asked, without what only explains: there a "not" turns nothing. */
const askedIn = (flat: string): string => {
  const sentences = flat.split(/(?<=[.?!]) /u);
  const asking = sentences.filter((sentence) => sentence.endsWith("?"));
  return (asking.length ? asking : sentences.slice(0, 1)).join(" ").replace(EITHER, " ");
};

/**
 * Whether two items say so themselves that they ask for different things: another
 * number, version, unit or name in code marks, a "not" in one of them, or
 * opposite words. One that has no number says nothing of the other's.
 */
const apart = (a: string, b: string): boolean => {
  const [one, two] = [a, b].map((text) =>
    text.normalize("NFC").replaceAll("’", "'").toLowerCase().replace(/\s+/gu, " ").trim(),
  );
  const [all, asked] = [(text: string) => text, askedIn].map((of) =>
    [one, two].map((text) => numbersIn(wordsOf(of(text)))),
  );
  // More numbers in what only explains the same question are no other question.
  const explained =
    !other(asked[0], asked[1]) &&
    (within(new Set(all[0]), new Set(all[1])) || within(new Set(all[1]), new Set(all[0])));
  return (
    (other(all[0], all[1]) && !explained) ||
    other(codeIn(one), codeIn(two)) ||
    NOT.test(askedIn(one)) !== NOT.test(askedIn(two)) ||
    OPPOSITES.some(([left, right]) => {
      const [l1, r1, l2, r2] = [left.test(one), right.test(one), left.test(two), right.test(two)];
      return (l1 && !r1 && r2 && !l2) || (r1 && !l1 && l2 && !r2);
    })
  );
};

type Listed = Pick<OpenAsk, "text" | "recommend" | "session" | "via" | "at" | "saidAt">;

/** What follows a recommended choice: why, or how. */
const REASON = /[;:(]|[.,](?=\s|$)| [—–-] | (?:because|since|porque|ya que|pois|já que)(?= )/u;
/** What so goes on is still the choice: "MIT, or Apache", "yes, but only the server". */
const GOES_ON =
  /^[\s,]*(?:and|or|but|only|except|unless|plus|y|o|pero|solo|sólo|salvo|e|ou|mas|só|exceto)(?!\p{L})/u;
/** Its words, or as it stands where all of them are small ones: "A" names an option. */
const named = (text: string): string =>
  wordsOf(text).join(" ") || text.replace(/[^\p{L}\p{N}]/gu, "");
/** The choice that a recommendation names, without its reasons: "MIT, it is the simplest" is "MIT". */
const choiceOf = (recommend = ""): string => {
  const flat = recommend.normalize("NFC").toLowerCase().trim();
  const end = REASON.exec(flat);
  const goesOn = end && GOES_ON.test(flat.slice(end.index + end[0].length));
  return named(end && !goesOn ? flat.slice(0, end.index) : flat);
};
/** What stands behind a colon: the choice itself in "option: keep", a reason in "MIT: the simplest". Nobody can tell which. */
const behindColon = (recommend = ""): string => {
  const at = recommend.search(/:(?=\s)/u);
  return at < 0 ? "" : choiceOf(recommend.slice(at + 1));
};
const differ = (one: string, two: string): boolean => one !== "" && two !== "" && one !== two;
const advisesOther = (a: Listed, b: Listed): boolean =>
  differ(choiceOf(a.recommend), choiceOf(b.recommend)) ||
  differ(behindColon(a.recommend), behindColon(b.recommend));
/** One row has one answer: a question told again has its newest advice; under a like title both have to advise the same. */
const mayShare = (a: Listed, b: Listed): boolean =>
  !apart(a.text, b.text) &&
  (covers(a.text, b.text) || covers(b.text, a.text) || !advisesOther(a, b));

/** More questions than this no row shows whole, and an answer to a row closes all of it. */
const ROW_MAX = 6;

/**
 * The open items as the rows that the person reads: those of one session that may
 * be about one thing stand together, the newest words first. Only the view is
 * loose. Each keeps its own id and closes by it, so two different questions in a
 * row are both there to read and none is lost. A guess stands only with guesses that
 * say the same step or question again. Alone is what is `apart` from any other of the row, or only has its title and advises
 * another choice. What goes past `ROW_MAX` begins a row of its own.
 */
export const twinsOf = <T extends Listed>(open: readonly T[]): T[][] => {
  const rows: T[][] = [];
  for (const ask of open) {
    const isGuess = ask.via === "text";
    const alike = isGuess ? (a: string, b: string): boolean => covers(a, b) || covers(b, a) : twins;
    const row = rows.find(
      (each) =>
        each.length < ROW_MAX &&
        (each[0].via === "text") === isGuess &&
        each[0].session === ask.session &&
        each.some(({ text }) => alike(text, ask.text)) &&
        each.every((one) => mayShare(one, ask)),
    );
    if (row) row.unshift(ask);
    else rows.push([ask]);
  }
  const said = ({ saidAt, at }: Listed): string => saidAt ?? at;
  return rows.map((row) => row.toSorted((a, b) => said(b).localeCompare(said(a))));
};

/**
 * The rows for an agent, which closes by id. Each entry of a row is one wording:
 * its first ask has the words, the others only repeat them, so their ids do.
 * Different words of a row stay, each with its own id.
 */
export const wordingsIn = <T extends Listed>(open: readonly T[]): T[][][] =>
  twinsOf(open).map((row) => {
    const said: T[][] = [];
    // The longest first: it has the words of the others.
    for (const ask of row.toSorted((a, b) => b.text.length - a.text.length)) {
      const same = said.find(([one]) => covers(one.text, ask.text));
      if (same) same.push(ask);
      else said.push([ask]);
    }
    return said;
  });

const shorten = (text: string, max: number): string => {
  const letters = Array.from(text);
  return letters.length > max
    ? `${letters
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : text;
};
/** Words without which two questions still differ: "which port" and "what port" do not. */
const contentOf = (word: string): string | null => {
  const [own] = wordsOf(word.toLowerCase());
  return own && !ASKING.has(own) ? own : null;
};

/**
 * Texts that stand in one list, each at most `max` letters. Where a cut would
 * leave out all in which one differs from another, its start is shortened
 * instead and the part that differs is shown: "Cleanup: remove rows… 30 days?".
 */
export const cutApart = (texts: readonly string[], max: number): string[] => {
  const all = texts.map((text) => {
    const words = text.split(" ").map((word) => ({ word, own: contentOf(word) }));
    return { text, words, has: new Set(words.map(({ own }) => own)) };
  });
  return all.map(({ text, words }) => {
    const plain = shorten(text, max);
    if (plain === text) return text;
    // The words that stand whole before the cut.
    const seen = plain.slice(0, -1).split(" ").length - 1;
    const places = new Set<number>();
    for (const rival of all) {
      if (rival.text === text) continue;
      let at = words.findIndex(({ own }) => own !== null && !rival.has.has(own));
      // The same words in another order, or less of them.
      if (at < 0) at = words.findIndex(({ word }, nth) => word !== rival.words[nth]?.word);
      if (at >= seen) places.add(at);
    }
    if (!places.size) return plain;
    const parts = [...places].toSorted((a, b) => a - b).slice(0, 3);
    const head = Math.floor(max / (parts.length + 2));
    const room = Math.floor((max - head) / parts.length) - 1;
    const shown = parts.map((at, nth) => {
      const word = Array.from(words[at].word);
      // Of a long path the end says most.
      if (word.length >= room) return `…${word.slice(1 - room).join("")}`;
      // One word before it, when there is room, and what follows.
      const start = at > 0 && word.length + words[at - 1].word.length + 2 < room ? at - 1 : at;
      const rest = words
        .slice(start, parts[nth + 1])
        .map(({ word: each }) => each)
        .join(" ");
      return shorten(rest, room).replace(/…$/u, nth + 1 < parts.length ? "" : "…");
    });
    return `${shorten(text, head)} ${shown.join("… ")}`;
  });
};
