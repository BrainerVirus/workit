// Whether what the small model quotes was said (docs/specs/requests.md, rule 2).
// A small model corrects typing while it copies, so its quote may differ from the
// message by a few letters in a word. What comes back is always the piece of the
// message itself, never the quote. In doubt it was not said: a missing line can
// be asked for again, an invented one cannot be told from a real one.

/** Stands where somebody else's text was cut out of a message. */
export const PASTED = "[pasted text]";

/** Every position stays. */
const straight = (text: string): string =>
  text.replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"').replaceAll("\u00a0", " ");

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/u));

/** They turn or narrow what is said: they stand in both, letter for letter, or it is no proof. */
const SENSE = setOf(
  `no not never none nothing nobody nor neither without only except unless until if but all every
  each any always before after more less instead stop off out and or cannot nunca nada nadie ningun
  ninguna ninguno ni sin solo solamente excepto salvo si siempre todo todos toda todas antes
  despues mas menos hasta pero tampoco jamas nao sem nenhum nenhuma apenas so sempre depois mais ate`,
);
/** "don't", "dont" and "doesnt": the mark is gone by then. */
const NEGATED = /^(?:do|does|did|ca|wo|is|are|was|were|should|would|could|have|has|had|must)nt$/u;
const hasSense = (word: string): boolean => SENSE.has(word) || NEGATED.test(word);

/** A copy may have one more or one less of these. */
const QUIET = setOf("a an the el la los las lo un una os as um uma");
/** Written out by a copy. */
const SHORT: Readonly<Record<string, string>> = {
  q: "que",
  k: "que",
  xq: "porque",
  pq: "porque",
  u: "you",
  ur: "your",
  pls: "please",
  plz: "please",
};

type Word = { word: string; from: number; to: number };

/** The words of `text` without case, accents and marks; what holds a digit stays as it is. */
export const wordsIn = (text: string): Word[] =>
  [...straight(text).matchAll(/\S*\d\S*|[\p{L}\p{M}]+(?:'[\p{L}\p{M}]+)*/gu)].flatMap((match) => {
    const isNumber = /\d/u.test(match[0]);
    const lead = isNumber ? /^[("'[{¿¡]*/u.exec(match[0])![0].length : 0;
    const raw = isNumber ? match[0].slice(lead).replace(/[)"'\]}.,;:!?]+$/u, "") : match[0];
    const from = match.index + lead;
    const plain = raw.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
    const word = isNumber ? plain : plain.replaceAll("'", "");
    return word ? [{ word, from, to: from + raw.length }] : [];
  });

/** Letters added, lost, changed or swapped with their neighbour; `most` + 1 when there are more. */
const lettersOff = (a: string, b: string, most: number): number => {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let [older, old]: [number[], number[]] = [[], Array.from({ length: b.length + 1 }, (_, n) => n)];
  for (let i = 1; i <= a.length; i++) {
    const now = [i];
    for (let j = 1; j <= b.length; j++) {
      const change = old[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      const isSwap = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      now.push(Math.min(change, old[j] + 1, now[j - 1] + 1, isSwap ? older[j - 2] + 1 : Infinity));
    }
    [older, old] = [old, now];
  }
  return Math.min(old[b.length], most + 1);
};

const sorted = (word: string): string => Array.from(word).toSorted().join("");

/** How far `copy` is from `typed`; null when it is another word. */
const off = (typed: string, copy: string): number | null => {
  if (typed === copy) return 0;
  if (/\d/u.test(typed + copy) || hasSense(typed) || hasSense(copy)) return null;
  if (Object.hasOwn(SHORT, typed) && SHORT[typed] === copy) return 1;
  const length = Math.min(typed.length, copy.length);
  // A short word is another one with each other letter; only two swapped ones are a slip.
  if (length < 4) return length > 1 && sorted(typed) === sorted(copy) ? 1 : null;
  // "Internal" and "external", "light" and "right": the start tells words apart.
  const isStart = typed[0] === copy[0] || (typed[0] === copy[1] && typed[1] === copy[0]);
  const most = length < 8 ? 1 : 2;
  const found = lettersOff(typed, copy, most);
  return isStart && found <= most ? found : null;
};

/** "thelist" for "the list", or the other way round. */
const isJoined = (one: string, first: string, second: string): boolean =>
  one === first + second &&
  ![one, first, second].some((word) => hasSense(word) || /\d/u.test(word));

type Match = { end: number; off: number };

/** Where `copy` ends when it begins at the word `start` of `typed`, in order and in one piece, and how far off it is. */
const follow = (typed: readonly Word[], copy: readonly Word[], start: number): Match | null => {
  const known = new Map<number, Match | null>();
  // One small word more or less for each four.
  const most = Math.floor(copy.length / 4);
  const from = (at: number, nth: number, loose: number): Match | null => {
    if (nth === copy.length) return { end: at - 1, off: 0 };
    if (at >= typed.length) return null;
    const key = (at * (copy.length + 1) + nth) * (most + 1) + loose;
    const seen = known.get(key);
    if (seen !== undefined) return seen;
    const found: Match[] = [];
    const add = (rest: Match | null, more: number): void => {
      if (rest) found.push({ end: rest.end, off: rest.off + more });
    };
    const [one, two] = [typed[at].word, copy[nth].word];
    const by = off(one, two);
    if (by !== null) add(from(at + 1, nth + 1, loose), by);
    if (by !== 0) {
      const [nextTyped, nextCopy] = [typed[at + 1]?.word, copy[nth + 1]?.word];
      if (nextCopy && isJoined(one, two, nextCopy)) add(from(at + 1, nth + 2, loose), 1);
      if (nextTyped && isJoined(two, one, nextTyped)) add(from(at + 2, nth + 1, loose), 1);
      if (nth > 0 && loose < most) {
        if (QUIET.has(one)) add(from(at + 1, nth, loose + 1), 1);
        if (QUIET.has(two)) add(from(at, nth + 1, loose + 1), 1);
      }
    }
    const best = found.toSorted((a, b) => a.off - b.off)[0] ?? null;
    known.set(key, best);
    return best;
  };
  return from(start, 0, 0);
};

/** The place of `quote` in `text` when only its typing was corrected. */
const nearly = (text: string, quote: string): [number, number] | null => {
  const [typed, copy] = [wordsIn(text), wordsIn(quote)];
  // One word alone, a letter off, is no proof.
  if (copy.length < 2) return null;
  let best: (Match & { start: number }) | null = null;
  for (let start = 0; start < typed.length; start++) {
    const found = follow(typed, copy, start);
    if (found && (!best || found.off < best.off)) best = { ...found, start };
  }
  return best && [typed[best.start].from, typed[best.end].to];
};

const exactly = (text: string, quote: string): [number, number] | null => {
  const words = quote.split(/\s+/u).filter(Boolean);
  if (!/\p{L}{2}/u.test(words.join(" "))) return null;
  // No "-" here: with the `u` flag an escaped one outside a class is a syntax error.
  const source = words.map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&")).join("\\s+");
  const found = new RegExp(`(?<![\\p{L}\\p{N}])${source}(?![\\p{L}\\p{N}])`, "iu").exec(
    straight(text),
  );
  return found && [found.index, found.index + found[0].length];
};

/** Somebody else's text stood there, or a part was left out. */
const hasGap = (text: string): boolean => text.includes(PASTED) || text.includes("[...]");

/** The piece of `text` that `quote` copies, whole words as the person typed them; null when it was not said. */
export const standsIn = (text: string, quote: string): string | null => {
  const copy = straight(quote.replaceAll('\\"', '"')).replace(/^[\s.…]+|[\s.,;…]+$/gu, "");
  if (hasGap(copy)) return null;
  const place = exactly(text, copy) ?? nearly(text, copy);
  if (!place) return null;
  const own = text.slice(...place);
  // A quote over the place of a paste is not in one piece.
  return hasGap(own) ? null : own.replace(/\s+/gu, " ");
};

/** More letters are no title. */
export const TITLE_MAX = 60;
const DENIES = /^(?:no|not|never|without|nunca|sin|nao|sem)$/u;

/**
 * The small model's title when it can stand beside the person's words, else
 * undefined: short, on one line, about something that `said` (the message and
 * the open requests) names, without a number or a "not" that is not there.
 */
export const titleFor = (
  title: string | undefined,
  words: string,
  said: string,
): string | undefined => {
  const plain = title?.replace(/^["“'\s]+|["”'\s.]+$/gu, "").replace(/\s+/gu, " ") ?? "";
  if (!/\p{L}{2}/u.test(plain) || plain.length > TITLE_MAX || /[\p{Cc}[\]<>"]/u.test(plain))
    return undefined;
  const [own, all] = [
    wordsIn(plain).map(({ word }) => word),
    wordsIn(said).map(({ word }) => word),
  ];
  // It says nothing that the words do not.
  if (standsIn(words, plain) === words) return undefined;
  const denies = (word: string): boolean => DENIES.test(word) || NEGATED.test(word);
  const isTrue = own.every((word) => !/\d/u.test(word) || all.includes(word));
  if (!isTrue || (own.some(denies) && !all.some(denies))) return undefined;
  const isNamed = own.some(
    (word) => word.length > 2 && !QUIET.has(word) && all.some((each) => off(each, word) !== null),
  );
  return isNamed ? plain : undefined;
};
