// Open items as one list of short lines, each with the words in which it differs.

/** Words without which two questions still differ: "which port" and "what port" do not. */
const SMALL = new Set(
  "a an the of for to is be now what which should shall would please el la los las lo un una de que qué cuál debería debe ser ahora o os as um uma qual quais deve deveria agora".split(
    " ",
  ),
);
const contentOf = (word: string): string | null => {
  const own = word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  return own && !SMALL.has(own) ? own : null;
};

/** At most `max` letters, and no half of a word unless that is a long one. */
export const shorten = (text: string, max: number): string => {
  const letters = Array.from(text);
  if (letters.length <= max) return text;
  const start = letters.slice(0, max - 1).join("");
  const words = /\s/u.test(letters[max - 1]) ? start : start.replace(/\s+\S{1,20}$/u, "");
  return `${words.trimEnd()}…`;
};

const marksOff = (text: string): string =>
  text
    .replace(/[*_`'"“”‘’«»<>‹›]+/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/^[\s.,;:!?¿¡()[\]]+|[\s.,;:!?¿¡()[\]]+$/gu, "")
    .toLowerCase();
/**
 * Whether `part` is `text` as some place shortened it, at any length and also in its middle. Each cut
 * leaves "…", so what stands around those has to be in `text`, in that order, from its start on.
 */
export const isShortOf = (part: string, text: string): boolean => {
  const pieces = part.split(/…|\.{3}/u).map(marksOff);
  const whole = marksOff(text);
  if (pieces.length < 2 || !whole.startsWith(pieces[0])) return false;
  let from = 0;
  return pieces
    .filter((piece) => /[\p{L}\p{N}]/u.test(piece))
    .every((piece) => {
      // Two pieces may share a word.
      from = whole.indexOf(piece, from);
      return from >= 0;
    });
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
