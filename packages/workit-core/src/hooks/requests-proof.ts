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

const PLAIN = /[\p{L}\p{M}]+(?:'[\p{L}\p{M}]+)*/gu;

/** The words of `text` without case, accents and marks; what holds a digit stays as it is. */
export const wordsIn = (text: string): Word[] => {
  const words: Word[] = [];
  const add = (raw: string, from: number, isNumber: boolean): void => {
    const plain = raw.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
    const word = isNumber ? plain : plain.replaceAll("'", "");
    if (word) words.push({ word, from, to: from + raw.length });
  };
  for (const { 0: chunk, index } of straight(text).matchAll(/\S+/gu)) {
    if (/\d/u.test(chunk)) {
      const lead = /^[("'[{¿¡]*/u.exec(chunk)![0].length;
      add(chunk.slice(lead).replace(/[)"'\]}.,;:!?]{1,9}$/u, ""), index + lead, true);
    } else for (const part of chunk.matchAll(PLAIN)) add(part[0], index + part.index, false);
  }
  return words;
};

/** Longer words are compared letter for letter alone. */
const LETTERS_MAX = 40;
/** A longer quote is one only as it stands. */
const WORDS_MAX = 80;
/** All that is loose in one answer ends after so long; what is left then is no proof. */
const LOOSE_MS = 50;
export const looseUntil = (): number => performance.now() + LOOSE_MS;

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
  if (Math.max(typed.length, copy.length) > LETTERS_MAX) return null;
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

/** Where `copy` stands in `typed`, in order and in one piece, with the fewest letters off. */
const nearest = (
  typed: readonly Word[],
  copy: readonly Word[],
  until: number,
): (Match & { start: number }) | null => {
  // What follows from a place is the same for each start, so it is worked out once.
  const known = new Map<number, Match | null>();
  // One small word more or less for each four.
  const most = Math.min(3, Math.floor(copy.length / 4));
  const from = (at: number, nth: number, loose: number): Match | null => {
    if (nth === copy.length) return { end: at - 1, off: 0 };
    if (at >= typed.length || performance.now() > until) return null;
    const key = (at * (copy.length + 1) + nth) * (most + 1) + loose;
    const seen = known.get(key);
    if (seen !== undefined) return seen;
    let best: Match | null = null;
    const add = (rest: Match | null, more: number): void => {
      if (rest && (!best || rest.off + more < best.off))
        best = { end: rest.end, off: rest.off + more };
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
    known.set(key, best);
    return best;
  };
  let best: (Match & { start: number }) | null = null;
  for (let start = 0; start < typed.length; start++) {
    const found = from(start, 0, 0);
    if (found && (!best || found.off < best.off)) best = { ...found, start };
  }
  return performance.now() > until ? null : best;
};

/** The place of `quote` in `text` when only its typing was corrected. */
const nearly = (text: string, quote: string, until: number): [number, number] | null => {
  const copy = wordsIn(quote);
  // One word alone, a letter off, is no proof.
  if (copy.length < 2 || copy.length > WORDS_MAX || performance.now() > until) return null;
  const typed = wordsIn(text);
  const best = nearest(typed, copy, until);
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

/** Such a word before or behind a quote turns or limits it; without it the quote may say the opposite. */
const TURNS = setOf(
  `no not never none nothing nobody nor neither without only except unless until if cannot nunca nada
  nadie ningun ninguna ninguno ni sin solo solamente excepto salvo tampoco jamas hasta nao sem
  nenhum nenhuma apenas dont doesnt didnt cant wont isnt arent wasnt werent shouldnt wouldnt
  couldnt havent hasnt mustnt`,
);
const LONG_TURNS = [...TURNS].filter((word) => word.length > 4);
const SWAPPED_TURNS = new Set([...TURNS].filter((word) => word.length > 2).map(sorted));
/** Also with a slip in it: "nto", "onyl", "dosnt". */
const turns = ({ word }: Word): boolean =>
  TURNS.has(word) ||
  (word.length > 2 && word.length < 12 && SWAPPED_TURNS.has(sorted(word))) ||
  (word.length > 3 &&
    word.length < 12 &&
    LONG_TURNS.some((each) => each[0] === word[0] && lettersOff(word, each, 1) < 2));
/** What a limit in the next part begins with: "add a menu, but not on phones". */
const LIMITS = setOf(
  "not without only except unless until if sin solo solamente excepto salvo hasta sem apenas",
);
const BUT = setOf("but pero mas");
const JOINS = setOf("and but then also y e pero luego tambien");

type Part = { from: number; to: number; words: Word[]; join?: string };

/** The parts of the sentence of `text` that has the place `from` to `to`: they end at a comma or before an "and". */
const partsAround = (text: string, from: number, to: number): Part[] => {
  const end = /[!?;\n]|\.(?=\s|$)/gu;
  let [first, last] = [0, text.length];
  for (const { index } of text.matchAll(end)) {
    if (index < from) first = index + 1;
    else if (index >= to) {
      last = index;
      break;
    }
  }
  const parts: Part[] = [];
  for (const each of wordsIn(text.slice(first, last))) {
    const word = { ...each, from: each.from + first, to: each.to + first };
    const part = parts.at(-1);
    const isInside = word.from > from && word.from < to;
    const isNew = !part || /[,:]/u.test(text.slice(part.to, word.from)) || JOINS.has(word.word);
    if (part && (!isNew || isInside)) {
      part.words.push(word);
      part.to = word.to;
    } else if (JOINS.has(word.word))
      parts.push({ from: word.to, to: word.to, words: [], join: word.word });
    else parts.push({ from: word.from, to: word.to, words: [word] });
  }
  for (const part of parts) if (part.words.length) part.from = part.words[0].from;
  return parts;
};

/** "No, blue": an answer, and no part of what follows. */
const isAnswer = ({ words }: Part): boolean => words.every(({ word }) => word === "no");

/**
 * The place of a quote with what turns it: from the start of its part of the
 * sentence, and to its end, where a "not" or "only" stands there; the whole
 * sentence when one stands in an earlier part, since it may reach this one.
 * Null when that is longer than what is kept.
 */
const withTurns = (
  text: string,
  from: number,
  to: number,
  most: number,
): [number, number] | null => {
  const parts = partsAround(text, from, to);
  const at = parts.findIndex((part) => part.words.some((word) => word.to > from));
  if (at < 0) return [from, to];
  const own = parts[at];
  let [start, end] = [from, to];
  if (own.words.some((word) => word.to <= from && turns(word))) start = own.from;
  if (own.words.some((word) => word.from >= to && turns(word))) end = own.to;
  const next = parts[at + 1];
  const [head] = next?.words ?? [];
  if (head && turns(head) && (LIMITS.has(head.word) || BUT.has(next.join ?? ""))) end = next.to;
  if (parts.slice(0, at).some((part) => !isAnswer(part) && part.words.some(turns))) {
    start = parts[0].from;
    end = Math.max(end, parts.at(-1)!.to);
  }
  return end - start > Math.max(most, to - from) ? null : [start, end];
};

const flat = (text: string): string => text.replace(/\s+/gu, " ");

/** What `quote` copies of `text`, whole words as the person typed them, and the same with a "not" or "only" that turns it. */
export const saidIn = (
  text: string,
  quote: string,
  { until = looseUntil(), most = 300 }: { until?: number; most?: number } = {},
): { quoted: string; words: string } | null => {
  const copy = straight(quote.replaceAll('\\"', '"')).replace(/^[\s.…]+|[\s.,;…]+$/gu, "");
  if (hasGap(copy) || copy.length > text.length * 2) return null;
  const place = exactly(text, copy) ?? nearly(text, copy, until);
  // A quote over the place of a paste is not in one piece.
  if (!place || hasGap(text.slice(...place))) return null;
  const whole = withTurns(text, ...place, most);
  if (!whole || hasGap(text.slice(...whole))) return null;
  return { quoted: flat(text.slice(...place)), words: flat(text.slice(...whole)) };
};

/** The words that are kept for `quote`; null when it was not said. */
export const standsIn = (text: string, quote: string): string | null =>
  saidIn(text, quote)?.words ?? null;

/** More letters are no title. */
export const TITLE_MAX = 60;
/** They name nothing, and need not be the person's. */
const SMALL = setOf(
  "a an the of in on at to for with by from per and or el la los las un una de del en para por con al y o os as um uma do da",
);
/** A title that begins so says what to do, and may say the opposite: "remove" for "add". */
const ACTS = setOf(
  `add remove delete drop fix make change show hide move rename enable disable open close keep put
  set use create update allow stop start let turn send save sort check test run build merge write
  give get click support do dont never always no not replace reset restore return skip agrega anade
  quita elimina borra arregla haz cambia muestra oculta mueve abre cierra pon usa crea actualiza
  permite envia manda guarda ordena revisa corre deja nunca siempre agregar anadir quitar eliminar borrar arreglar hacer
  cambiar mostrar ocultar mover abrir cerrar poner usar crear actualizar permitir enviar mandar
  guardar ordenar revisar correr dejar`,
);

/**
 * The small model's title when it can stand beside the person's words, else
 * undefined: short, on one line, the name of a thing and not an action, and each
 * word of it in `said` (the message and the open requests), but for small ones.
 */
export const titleFor = (
  title: string | undefined,
  words: string,
  said: string,
  until = looseUntil(),
): string | undefined => {
  if (!title || title.length > TITLE_MAX * 2 || performance.now() > until) return undefined;
  const plain = flat(title).replace(/^["“'\s]+|["”'\s.]+$/gu, "");
  if (plain.length > TITLE_MAX || /[\p{Cc}[\]<>"]/u.test(plain)) return undefined;
  const own = wordsIn(plain).map(({ word }) => word);
  const first = own.find((word) => !SMALL.has(word));
  if (!first || ACTS.has(first)) return undefined;
  // It says nothing that the words do not.
  if (
    own.join(" ") ===
    wordsIn(words)
      .map(({ word }) => word)
      .join(" ")
  )
    return undefined;
  const all = wordsIn(said);
  const isSaid = (word: string): boolean =>
    SMALL.has(word) || all.some((each) => off(each.word, word) !== null);
  return own.every(isSaid) && performance.now() <= until ? plain : undefined;
};
