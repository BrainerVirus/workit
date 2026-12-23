// What an answer says is waiting for the person (docs/specs/catch-up.md): the
// **Needs you** list at its end, else the sentences that ask. Pure text in,
// asks out; hooks/needs-you.ts keeps them. The patterns are the ones measured
// on 180 answers read by hand: 7 lists, 0 false; with the sentences 35 of 41 asks, 2 false.

export type Ask = {
  text: string;
  /** The agent's own answer to it, when it gave one. */
  recommend?: string;
};

/** `complete`: a **Needs you** list, which names all that is open. Another heading only adds. */
export type AskList = { asks: Ask[]; complete: boolean };

const HEADING =
  /^\s*(?:#{1,4}\s*|\*\*)\W*((?:still |also )?(?:needs? (?:you|your \w+)|(?:what )?i need (?:from )?you|waiting (?:on|for) you|(?:\w+ )?(?:decisions?|questions?|steps?|to-?dos?) for you|(?:still )?pending (?:for|on) you|for you|your (?:call|decision|turn)|yours to decide|still yours|for you to (?:do|decide)|preguntas para ti|necesito de ti|pendiente tuyo)[^*\n]{0,40})\W*(?:\*\*)?:?\s*(.*)$/i;
/** The contract's own heading, which a weak model may translate or leave without its marks. */
const NEEDS_YOU = /^(?:needs you|necesito de ti|pendiente tuyo)\b/i;
const BARE_NEEDS_YOU = /^\s*needs you\s*:?\s*$/i;
const NEXT_HEADING = /^\s*(?:#{1,4}\s+\S|\*\*[^*]{2,70}\*\*:?\s*$|---+\s*$)/;
const BULLET = /^(\s*)(?:[-*+•]|\d+[.)])\s+(.*)$/;
/** "nothing", "nothing right now", "nada": no ask, so no list. */
const NOTHING = /^\W*(?:nothing|none|nada|ningun[oa]?|nenhuma?|n\/a)\b[^,;:]{0,40}$/i;

const NOT_ASKED =
  /\b(?:nothing|no one|none|not|n't|never|without|no)\b[^.?!]{0,40}\b(?:need|needs|for you|from you|waiting on you)\b|nothing (?:here )?(?:needs|for) you|if (?:it|one|something) needs you|before|yesterday/i;
const ASKS =
  /\b(?:needs? (?:you\b|your (?:ok|yes|call|decision|answer|approval|input|go))|need(?:ed)? from you|waiting (?:on|for) (?:you\b|your)|pending (?:for|on) you|pending your|your (?:call|decision|ok|approval|go-ahead|confirmation)\b|you(?:'ll| still)? need to|(?:when|once|until|after|if) you (?:approve|say|tell me|confirm|answer|decide|'?ve (?:pushed|approved)|give)|up to you|you decide|tell me (?:when|which|if|whether|to)|your .{0,30} is still pending)/i;
const QUESTION =
  /\b(?:should|shall|do|can|may|could) (?:i|we)\b|\b(?:do|would|did|are|can|could|will) you\b|want me|okay|\bok\b|which|agree|¿|\bor\b|is (?:this|that|it)/i;

/** The answer without code blocks and quotes: what they say is not said to the person. */
const spoken = (text: string): string =>
  text
    .replace(/```[^]*?(?:```|$)/g, "")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");

const RECOMMEND = String.raw`(?:i(?:'d)? recommend|recommended|recommendation|(?:te )?recomiendo|(?:mi )?recomendación|(?:eu )?recomendo)`;
const IN_BRACKETS = new RegExp(String.raw`[([]\s*${RECOMMEND}\s*:?\s*([^]*)[)\]]\W*$`, "i");
const AT_THE_END = new RegExp(
  String.raw`(?:^|[.?!;,]|\s[—–-])\s*\W{0,3}${RECOMMEND}\s*:\s*([^]*)$`,
  "i",
);

const plain = (text: string): string =>
  text
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** An item's words and the recommendation at its end. */
export const askOf = (raw: string): Ask => {
  const text = plain(raw);
  const found = IN_BRACKETS.exec(text) ?? AT_THE_END.exec(text);
  const recommend = found?.[1].trim();
  // The mark that ends the question belongs to it, not to the recommendation.
  const kept = found && text.slice(0, found.index + (/^[.?!]/.test(found[0]) ? 1 : 0)).trim();
  return recommend && kept ? { text: kept, recommend } : { text };
};

/** The last list under a heading of the "Needs you" kind, or null. A list of nothing is none. */
export const readList = (text: string): AskList | null => {
  let items: string[] = [];
  let intro: string | null = null;
  let complete = false;
  let on = false;
  let blank = false;
  let indent = 0;
  for (const line of spoken(text).split("\n")) {
    const heading = HEADING.exec(line);
    if (heading || BARE_NEEDS_YOU.test(line)) {
      on = true;
      items = [];
      complete = !heading || NEEDS_YOU.test(heading[1]);
      intro = heading?.[2].replace(/^[\s*:]+/, "").trim() || null;
    } else if (on && NEXT_HEADING.test(line)) on = false;
    else if (on && line.trim()) {
      const bullet = BULLET.exec(line);
      if (bullet && (!items.length || bullet[1].length <= indent)) {
        if (!items.length) indent = bullet[1].length;
        items.push(bullet[2]);
      } else if (items.length && (!blank || /^\s/.test(line)))
        items[items.length - 1] += ` ${line.trim()}`;
      else if (items.length) on = false;
      else intro = intro === null ? line.trim() : `${intro} ${line.trim()}`;
    }
    blank = !line.trim();
  }
  // A line before the bullets introduces them; without bullets it is the ask.
  const asks = (items.length || intro === null ? items : [intro])
    .filter((item) => /\p{L}/u.test(item) && !NOTHING.test(item))
    .map(askOf);
  return asks.length ? { asks, complete } : null;
};

/** The sentences that ask the person something: an open question near the end, or "needs your OK". */
export const readSentences = (text: string): Ask[] => {
  const paragraphs = spoken(text)
    .split("\n")
    // "**Needs you**: nothing" is no ask; with asks under it, readList has them.
    .filter((line) => !HEADING.test(line) && !BARE_NEEDS_YOU.test(line))
    .join("\n")
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.trim());
  return paragraphs.flatMap((paragraph, at) =>
    paragraph
      .split(/(?<=[.?!])\s+|\n/)
      .map((sentence) => sentence.trim())
      .filter(
        (sentence) =>
          sentence.length > 5 &&
          ((ASKS.test(sentence) && !NOT_ASKED.test(sentence)) ||
            (at >= paragraphs.length - 3 &&
              /\?[*_ )]*$/.test(sentence) &&
              QUESTION.test(sentence))),
      )
      .map((sentence) => askOf(sentence.replace(BULLET, "$2"))),
  );
};
