// What an answer says is waiting for the person (docs/specs/catch-up.md): the
// **Needs you** list at its end, else the sentences that ask. Pure text in,
// asks out; hooks/needs-you.ts keeps them. The patterns are the ones measured
// on 180 answers read by hand (7 lists, 0 false; with the sentences 35 of 41 asks,
// 2 false), then narrowed on 6,110 answers without a list (the same document).

import { unemphasized } from "../needs-you";

export type Ask = {
  text: string;
  /** The agent's own answer to it, when it gave one. */
  recommend?: string;
  /** What waits for the answer: "(blocks: api)". */
  piece?: string;
};

/** `own`: some of it stands under "Needs you" itself; `unsure`: what a paragraph between the items asks. */
export type AskList = { asks: Ask[]; own?: true; unsure?: Ask[] };

const HEADING =
  /^\s*(?:#{1,6}\s*|\*\*|__)\W{0,20}((?:still |also )?(?:needs? (?:you|your \w+)|(?:what )?i need (?:from )?you|waiting (?:on|for) you|(?:\w+ )?(?:decisions?|questions?|steps?|to-?dos?) for you|(?:still )?pending (?:for|on) you|for you|your (?:call|decision|turn)|yours to decide|still yours|for you to (?:do|decide)|preguntas para ti|necesito de ti|pendiente tuyo|te necesita|precisa de você)[^*_\n]{0,40})\W{0,20}?(?:\*\*|__)?:?/i;
/** Of these only the list that the contract asks for, which has all that is open. */
const OWN_HEADING = /(?<!\p{L})(?:needs? you|te necesita|precisa de você)(?!\p{L})/iu;
/** The contract's own heading, which a weak model may leave without its marks. */
const BARE_NEEDS_YOU = /^[\W_]{0,20}needs you[\W_]{0,20}(?:\d+[\W_]{0,20})?$/i;
/** The same in Spanish and Portuguese, where it is also a sentence: a heading only right above its items. */
const BARE_OTHER =
  /^[^\p{L}\p{N}?¿*+•-]{0,20}(?:te necesita|precisa de você)[^\p{L}\p{N}?]{0,20}(?:\d+[^\p{L}\p{N}?]{0,20})?$/iu;
const BULLET =
  /^(\s*)(?:#{1,6}\s+)?(?:[-*+•]\s+(?:\*\*)?(?:\d+[.)](?:\*\*)?\s+)?|(?:\*\*)?\d+[.)](?:\*\*)?\s+)(.*)$/;
const CHECKBOX = /^\[ \]\s+/;
const TABLE_ROW = /^\s*\|(.*)\|\s*$/;
/** "nothing", "nothing right now", "nada, the tests run": no ask, so no list. */
const NOTHING =
  /^\W*(?:nothing|none|nada|ningun[oa]?|nenhuma?|n\/a)(?:\s+(?:right now|now|for now|at the moment|yet|today|else|more|new|open|pending|needed|needs you|is needed|is open|waits(?: for you)?|for you|from you|por ahora|de momento))*\W*(?:$|[,;.:—–-]\s(?![^]*(?:\?|\b(?:but|except|unless|and|pero|salvo)\b)))/i;
/** More items than a person reads; what follows is counted, not dropped silently. */
const MOST = 100;

/** Where a clause starts that only says when, why or which: up to the next mark, or the words that ask, it asks nothing. "That needs …" is a main clause. */
const ASIDE =
  /(?<![\p{L}\d'’-])(?:(?:only )?if|when(?:ever)?|once|until|unless|after(?! that)|before|while|because|since|as soon as|(?<=[\p{L}\d] )(?<!\b(?:and|but|so) )that(?= (?:still |really )?(?:needs?|waits?|is)\b)|(?<!\bafter )that(?![^,;:.?!]* (?:needs|waits|waiting|your)\b)|which|who|whose|what|how|why|si|cuando|hasta|porque|(?<!\b(?:necesito|preciso) )que|quando|até|se)(?![\p{L}\d'’-])(?:[^,;:.?!()—–]{4,}?(?= (?:i (?:still |also )?need your?\b|tell me (?:when|which|if|whether|what|to)\b|you(?:'ll| will) need to\b|necesito (?:que|tu)\b|preciso (?:que|d[ae] sua)\b))|[^,;:.?!()—–]*)/giu;
/** What somebody else said, or a name. */
const QUOTED = /"[^"]*"|“[^“”]*”|«[^«»]*»|`[^`]*`/g;
/** "What I need from you: …", "the only thing that needs you is …", "how we ship is your call": the clause is the ask. */
const CLEFT =
  /^\W*(?:how|what|which|who|when|where|whether|why)\b[^,;:.?!]* is (?:still )?(?:your (?:call|decision)|up to you)\b|\bwhat you(?: still)? need to do\b|\b(?:(?:what|things?|one|step|part) (?:that )?(?:i )?(?:still )?needs? (?:from )?you(?: is\b| are\b|r?\s*:)|(?:one|two|three|only)\b[^,;:.?!]{0,40} that (?:still )?needs? you)/i;
/** "Once you approve it, the upload starts": it waits for them. "Posts only after you approve" says how something works. */
const WAITS =
  /(?<!\bonly )\b(?:(?:when(?:ever)?|once|until|after|as soon as) you(?:'ve)? (?:approved?|confirm|answer|decide|give (?:the|your))|if you (?:approve|answer))\b/i;
/** These words wait only with a step that is held beside them. */
const HOLDS =
  /\b(?:when|once|until|after|if|as soon as) you(?:'ve)? (?:approved?|say|tell me|confirm|answer|decide|give)\b/i;
const HELD =
  /\bi(?:'ll| will|'m (?:holding|not)| won't|(?: only)? \w+ (?:it|them|this|that))\b|\b(?:nothing|on hold|ready|stays?|waits?|won't)\b|^\W*no\b/i;
/** "If it looks wrong, tell me": an offer. */
const OFFER = /^\W*if\b[^.?!]*\btell me\b(?! (?:when|which|whether|what|if|to)\b)/i;
const NOT_ASKED =
  /(?:\b(?:nothing|no one|none|not|never|without|no)|n't)\b[^.?!,;]{0,40}\b(?:need|needs|for you|from you|waiting on you)\b|\bonly need you\b|\bask (?:you )?for your\b|\byesterday\b|\b(?:as|by|keep|kept|matched|recorded|covers?) your (?:decision|approval|ok)\b|\byour (?:decision|approval|ok) (?:is recorded|was|covered)\b|\b(?:list|section|heading|panel)\b[^.?!]{0,40}\bneeds? you\b|^\W*needs you (?:is|now|only|shows?|has|lists?)\b/i;
const ASKS =
  /\b(?:needs? (?:you\b|your (?:ok|yes|call|decision|answer|approval|input|go))|need(?:ed)? from you|wait(?:s|ing)? (?:on|for) (?:you\b|your)|pending (?:for|on) you|pending your|your (?:call|decision|ok|approval|go-ahead|confirmation)\b|you(?:'ll| still)? need to|up to you|you decide\b|your .{0,30} is still pending)|(?:^|[,;:.—–-]|\b(?:please|just|then|and|so|or|also|otherwise) )\W{0,4}(?:tell me|dime|me diga|diga-me)(?!\p{L})|(?<!\p{L})(?:(?:necesito|preciso d[ae]|esper(?:o|ando)|aguard(?:o|ando)|falta) (?:a )?(?:tu|sua|su)(?!\p{L})|(?<!\b(?:no|não) )(?:necesito|preciso) que )/iu;
const QUESTION =
  /\b(?:should|shall|do|can|may|could) (?:i|we)\b|\b(?:do|would|did|are|can|could|will) you\b|want me|okay|\bok\b|which|agree|¿|\bor\b|is (?:this|that|it)|(?<!\p{L})(?:posso|podemos|devo|quer|você|qual|prefere)(?!\p{L})/iu;
/** Said outright: it stays an ask also where the answer says that nothing waits. */
const ORDER =
  /\bi (?:still |also )?need your?\b|(?:^|[,;:.—–-] ?|\b(?:please|just|then|and|so|or|also) )tell me\b|(?<!\p{L})(?:dime|me diga|diga-me|necesito (?:que|tu)|preciso (?:que|d[ae] sua))(?!\p{L})/iu;
/** The answer says of the whole that nothing waits; "nothing else", "nothing in the docs" and "nothing except" do not. */
const NOTHING_WAITS =
  /(?:^|[.!?,;:)\n—–-]|\b(?:and|so|y|e) )[\s*_]{0,4}(?:nothing (?:needs you|waits for you|is waiting (?:for|on) you|is needed from you|for you)|no necesito nada(?: de ti)?|não preciso de nada(?: de você)?|nada (?:te necesita|precisa de você))(?: (?:right now|now|yet|today|for now|at the moment|until (?!you\b)[^.?!,;\n]{1,60}|por ahora|ahora|de momento|agora|por enquanto))?[*_]{0,2}(?=\s{0,2}(?:[.!;:)\n—–-]|$)|,(?! (?:but|except|besides|unless|salvo|excepto|exceto|menos)\b))|(?:needs you|te necesita|precisa de você)[\W_]{0,12}(?:nothing|none|nada)\b(?! (?:else|more|but|except))/iu;

/** Languages of a code block that is typed into a shell. */
const SHELL =
  /^\s*[`~]{3,}\s*(?:sh|bash|zsh|fish|shell|console|terminal|powershell|pwsh|ps1|cmd|bat)\b/i;
const COMMAND_MAX = 100;

/** A code block that is not said to the person: whether its lines are for a shell, and its first command, whole. */
type Block = { shell: boolean; first: string };

const blockOf = (lines: readonly string[]): Block => {
  const [fence, ...rest] = lines;
  const own = rest.map((line) => line.trim());
  const from = own.findIndex((line) => line && !/^(?:#|\/\/|::)/.test(line));
  const command: string[] = [];
  // A line that ends with a backslash goes on in the next one.
  for (const line of from < 0 ? [] : own.slice(from)) {
    command.push(line.replace(/\s*\\$/, ""));
    if (!line.endsWith("\\")) break;
  }
  return {
    shell: SHELL.test(fence),
    first: command.join(" ").replace(/^(?:[$%>]|PS>) /, ""),
  };
};

/** Cut only what is masked: the start of a secret alone would not be known as one. */
const shortCommand = (command: string, mask: Mask): string => {
  const letters = Array.from(mask(command));
  return letters.length > COMMAND_MAX
    ? `${letters.slice(0, COMMAND_MAX).join("")}…`
    : letters.join("");
};

/**
 * The answer without code blocks and quotes: what they say is not said to the
 * person. A block that never ends would hide the rest, so its text counts.
 * A block comes out as what an item above it needs of it.
 */
const spoken = function* (text: string): Generator<string | Block> {
  const all = text.split("\n").map((line) => line.replace(/\r$/, ""));
  const marks = all.map((line) => /^\s*(`{3,}|~{3,})/.exec(line)?.[1]);
  const closes = (from: number, mark: string): number => {
    for (let at = from + 1; at < all.length; at++)
      if (marks[at]?.startsWith(mark) && all[at].trim() === marks[at]) return at;
    return all.length;
  };
  let whole = true;
  for (let at = 0; at < all.length; at++) {
    const mark = marks[at];
    if (!mark) {
      if (!/^\s*>/.test(all[at])) yield all[at];
    } else if (whole) {
      const end = closes(at, mark);
      if (end === all.length) whole = false;
      else {
        yield blockOf(all.slice(at, end));
        at = end;
      }
    }
  }
};

const RECOMMEND = String.raw`(?:i(?:'d)? recommend|recommended|recommendation|(?:te )?recomiendo|(?:mi )?recomendación|(?:eu )?recomendo)`;
const IN_BRACKETS = new RegExp(String.raw`[([]\s?${RECOMMEND}\s?:?`, "i");
const AT_THE_END = new RegExp(String.raw`(?:[.?!;,]|\s[—–-])\s?\W{0,3}${RECOMMEND}\s?:`, "i");

const plain = (text: string): string =>
  text
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Without a first `**` that closes: its partner went with a bullet. One pattern for it all is slow on a long text. */
const unpaired = (text: string): string => {
  const at = text.indexOf("**");
  return at > 0 &&
    /[\p{L}\p{N}.?!:)\]"'\uE000]$/u.test(text.slice(Math.max(0, at - 2), at)) &&
    /^(?:[\s.,:;!?]|$)/.test(text.slice(at + 2, at + 3))
    ? text.slice(0, at) + text.slice(at + 2)
    : text;
};

/** One line without emphasis; code as the agent wrote it. */
const tidy = (text: string): string =>
  unemphasized(
    text.replace(/\s+/g, " ").trim(),
    (inner, ticks) => ticks + inner + ticks,
    unpaired,
  ).trim();

/** Where the bracket open before `from` closes; the end of the text when it never does. */
const closing = (text: string, from: number): number => {
  let depth = 1;
  for (let at = from; at < text.length; at++) {
    if (text[at] === "(" || text[at] === "[") depth += 1;
    else if (text[at] === ")" || text[at] === "]") depth -= 1;
    if (depth === 0) return at;
  }
  return text.length;
};

const BLOCKS = /\s*[([]\s?blocks\s?:\s?[`'"]?([\w./#-]{1,80})[`'"]?\s?[)\]]/i;

/** An item's words, the recommendation in or behind them, and the piece it blocks. */
export const askOf = (raw: string): Ask => {
  const said = tidy(raw);
  const piece = BLOCKS.exec(said)?.[1];
  const ask = advised(piece ? said.replace(BLOCKS, "").trim() : said);
  return piece && ask.text ? { ...ask, piece } : ask;
};

const advised = (text: string): Ask => {
  const inside = IN_BRACKETS.exec(text);
  const found = inside ?? AT_THE_END.exec(text);
  if (!found) return { text };
  const from = found.index + found[0].length;
  const to = inside ? closing(text, from) : text.length;
  const mark = /[*_](?=\p{L})/u.exec(found[0])?.[0];
  const advice = text.slice(from, to).trim();
  // "*I recommend: A*" gave its first mark away.
  const recommend = mark && advice.endsWith(mark) ? advice.slice(0, -1) : advice;
  // The mark that ends the question belongs to it, not to the recommendation.
  const before = text.slice(0, found.index + (/^[.?!]/.test(found[0]) ? 1 : 0));
  const after = text.slice(to + 1).trimStart();
  // "A or B? (I recommend: A)." has one mark too many without its brackets.
  const kept = tidy(
    /^[.,;:!?]/.test(after)
      ? before.trimEnd() + (/[.,;:!?]\s*$/.test(before) ? after.slice(1) : after)
      : `${before} ${after}`,
  );
  return recommend && kept ? { text: kept, recommend } : { text };
};

/** Small words and helpers: "should I merge the fix" asks what "merge fix" asks. */
const SMALL = new Set(
  "a an the of please i we can could may might shall should would do now still also el la los las un una por favor".split(
    " ",
  ),
);
const EDGE = new Set(" .,;:!?¿¡()[]{}\"'“”‘’«»…*_`~");
/** A word without the marks around it: "`#12`?" is "#12". */
const unmarked = (word: string): string => {
  let from = 0;
  let to = word.length;
  while (from < to && EDGE.has(word[from])) from += 1;
  while (to > from && EDGE.has(word[to - 1])) to -= 1;
  return word.slice(from, to);
};

/** The words that tell one ask from another, in their order. */
const distinctive = (text: string): string[] => {
  const words = plain(text.normalize("NFC")).split(" ").map(unmarked).filter(Boolean);
  // "plan A" names something.
  const own = words.filter(
    (word, at) => !SMALL.has(word.toLowerCase()) || (at > 0 && word === "A"),
  );
  return (own.length ? own : words).map((word) => word.toLowerCase());
};

/** Equal for the same ask in another case, markdown or with other small words; else another ask. */
export const askKey = (text: string): string => distinctive(text).join(" ");

/** "Which one?" does not say what it is about. */
export const isVague = (text: string): boolean => distinctive(text).length < 3;

type Level = { hash: number } | { bold: true };

const levelOf = (line: string): Level | null => {
  const hash = /^\s{0,3}(#{1,6})\s*\S/.exec(line);
  if (hash) return { hash: hash[1].length };
  // "**1. Pick a color**" is an item, and "__init__" a name.
  return /^\s{0,3}(\*\*|__(?![a-z\d_]+__))(?!\d+[.)])[^*]{2,70}\1:?\s*$/.test(line)
    ? { bold: true }
    : null;
};

/** Does `next` end the list under `own`? A bold line ranks below every #, and above ### under a bold one. */
const ends = (own: Level, next: Level): boolean => {
  if ("bold" in own) return "bold" in next || next.hash <= 2;
  return "hash" in next && next.hash <= own.hash;
};

/** Whether the sentence itself puts something to the person: not a clause beside it, not quoted words. */
const states = (said: string, quiet: boolean): boolean => {
  if (quiet) {
    if (OFFER.test(said) || /\btell me if (?:you|any)/i.test(said)) return false;
  } else if (CLEFT.test(said) || WAITS.test(said) || (HOLDS.test(said) && HELD.test(said)))
    return true;
  if (OFFER.test(said)) return false;
  const main = said.replace(ASIDE, "");
  return (quiet ? ORDER : ASKS).test(main) && !NOT_ASKED.test(main);
};

/** Longer than this no sentence is one that a person is asked. */
const SENTENCE_MAX = 2_000;

/** `open`: where a question is still one; `quiet`: the answer says that nothing waits. */
const asking = (sentence: string, open: boolean, quiet = false): boolean => {
  if (sentence.length > SENTENCE_MAX) return false;
  const said = plain(sentence.replace(BULLET, "$2").replace(QUOTED, "…"));
  return (
    said.length > 5 &&
    ((open && /\?[_ )]*$/.test(said) && QUESTION.test(said)) || states(said, quiet))
  );
};

const sentences = (paragraph: string): string[] =>
  paragraph.split(/(?<=[.?!])\s+|\n/).map((sentence) => sentence.trim());

/** What is found in the parts of an answer under a heading of the "Needs you" kind. */
class Listed {
  readonly items: string[] = [];
  /** Paragraphs that belong to no item. */
  readonly prose: string[] = [];
  private indent = 0;
  private open = false;
  private blank = true;
  private subheading: { text: string; items: number } | null = null;
  /** The first row of a table: its header, unless no rule follows. */
  private header: string | null = null;
  private inTable = false;
  /** How many items there were when one last got its command. */
  private told = 0;
  private readonly from: number;
  private readonly said: number;

  constructor(before: Listed | null) {
    if (before) {
      this.items.push(...before.items);
      this.prose.push(...before.prose);
    }
    this.from = this.items.length;
    this.said = this.prose.length;
  }

  private row(cells: string): void {
    const rule = /^[\s|:-]*$/.test(cells);
    if (rule) this.header = null;
    this.tableEnds();
    const words = cells
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => /\p{L}/u.test(cell))
      .join(" · ");
    if (!rule && !this.inTable) this.header = words;
    else if (words) this.items.push(words);
    this.inTable = true;
    this.open = false;
  }

  private tableEnds(): void {
    if (this.header) this.items.push(this.header);
    this.header = null;
  }

  /** A subheading with nothing listed under it is an item by itself. */
  private settle(): void {
    if (this.subheading && this.subheading.items === this.items.length)
      this.items.push(this.subheading.text);
    this.subheading = null;
  }

  line(line: string): void {
    const bullet = BULLET.exec(line);
    const table = TABLE_ROW.exec(line);
    if (!table) {
      this.tableEnds();
      this.inTable = false;
    }
    if (!line.trim() || /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) this.blank = true;
    else if (table) this.row(table[1]);
    else if (bullet && !(this.open && bullet[1].length > this.indent)) {
      if (!this.open || bullet[1].length < this.indent) this.indent = bullet[1].length;
      // A ticked one is done.
      this.open = !/^\[x\]/i.test(bullet[2]);
      if (this.open) this.items.push(bullet[2].replace(CHECKBOX, ""));
      this.blank = false;
    } else if (levelOf(line)) {
      this.settle();
      this.subheading = { text: line.replace(/^[\s#]+/, ""), items: this.items.length };
      this.open = false;
      this.blank = true;
    } else {
      if (this.open && (!this.blank || /^\s/.test(line)))
        this.items[this.items.length - 1] += ` ${line.trim()}`;
      else if (this.blank || this.prose.length === this.said) this.prose.push(line.trim());
      else this.prose[this.prose.length - 1] += `\n${line.trim()}`;
      this.blank = false;
    }
  }

  /** "Then run:" says nothing without the command below it; more of the block would be too long. */
  block({ shell, first }: Block, mask: Mask): void {
    const item = this.open ? this.items[this.items.length - 1] : undefined;
    if (item && first && (shell || /:\W*$/.test(item)) && this.told < this.items.length)
      this.told = this.items.push(`${this.items.pop()} \`${shortCommand(first, mask)}\``);
  }

  end(): void {
    this.tableEnds();
    this.settle();
    // Without items each paragraph is an ask.
    if (this.items.length > this.from) return;
    this.items.push(...this.prose.splice(this.said).map((text) => text.replace(/\n/g, " ")));
  }
}

/** What stands on the heading's own line: "**Needs you**: approve the text". */
const behind = (line: string, heading: RegExpExecArray): string => {
  if (line.trimStart().startsWith("#") && !heading[1].includes(":")) return "";
  const [title] = heading[1].split(":");
  return line.slice(line.indexOf(title) + title.length).replace(/^(?:[\s*:]|__)+/, "");
};

/** Masks secrets in one ask, before it is taken apart. */
type Mask = (text: string) => string;
const same: Mask = (text) => text;

/** The list under the headings of the "Needs you" kind, or null. A list of nothing is none. */
export const readList = (text: string, mask = same): AskList | null => {
  let listed: Listed | null = null;
  let level: Level | null = null;
  let own = false;
  /** Where the items under "Needs you" start; null under another heading. */
  let from: number | null = null;
  const real = (item: string): boolean => /\p{L}/u.test(item) && !NOTHING.test(item);
  const close = (all: Listed): void => {
    all.end();
    own ||= from !== null && all.items.slice(from).some(real);
  };
  const lines = [...spoken(text)];
  const aboveItems = (at: number): boolean => {
    const next = lines
      .slice(at + 1, at + 4)
      .find((line) => typeof line !== "string" || line.trim());
    return typeof next === "string" && (BULLET.test(next) || TABLE_ROW.test(next));
  };
  for (const [at, line] of lines.entries()) {
    if (typeof line !== "string") {
      if (level) listed?.block(line, mask);
      continue;
    }
    const bare = BARE_NEEDS_YOU.test(line) || (BARE_OTHER.test(line) && aboveItems(at));
    const heading = bare ? null : HEADING.exec(line);
    const next = levelOf(line);
    if (level && listed && next && !ends(level, next)) listed.line(line);
    else if (bare || heading) {
      if (listed) close(listed);
      listed = new Listed(listed);
      from = bare || OWN_HEADING.test(heading?.[1] ?? "") ? listed.items.length : null;
      level = next ?? { bold: true };
      const rest = heading ? behind(line, heading) : "";
      if (/\p{L}/u.test(rest)) listed.line(rest);
    } else if (level && next) level = null;
    else if (level) listed?.line(line);
  }
  if (!listed) return null;
  close(listed);
  const items = listed.items.filter(real);
  const unsure = listed.prose.flatMap((paragraph) =>
    sentences(paragraph).filter((sentence) => asking(sentence, true)),
  );
  if (!items.length) return null;
  const more = items.length - MOST;
  return {
    asks: [
      ...items.slice(0, MOST).map((item) => askOf(mask(item))),
      ...(more > 0 ? [{ text: `${more} more in the list of this answer` }] : []),
    ],
    ...(own ? { own } : {}),
    ...(unsure.length ? { unsure: unsure.map((sentence) => askOf(mask(sentence))) } : {}),
  };
};

/**
 * `- Settled: license is MIT [a1b2c3]`: what an answer settled, and at the end of
 * the line the id that its note gave. As a list, since Markdown joins plain lines
 * into one paragraph; both are read. Only the form is read, never the words: a
 * list of words that say "still open" has no end in any language, and a question
 * that closes wrongly is lost, while one that stays is only shown again.
 * `- Yours: the login [a1b2c3]`, in the same form: the person does it themselves.
 */
const SETTLED =
  /^ {0,3}(?:(?:[-*+•]|\d{1,2}[.)]) {1,3})?(\*\*|__|)(settled|yours)(?::\1|\1:) *(\S.*?) *\[`?([0-9a-f]{6})`?\][ *_]*$/i;
/** One that begins so and is wrong in its form closes nothing, and says nothing about the others. */
const SETTLED_START =
  /^ {0,3}(?:(?:[-*+•]|\d{1,2}[.)]) {1,3})?(\*\*|__|)(?:settled|yours)(?::\1|\1:)/i;
const ANY_ID = /(?<![\p{L}\p{N}])[0-9a-f]{6}(?![\p{L}\p{N}])/iu;
/** A line for the person is short; a longer one is something else. */
const SETTLED_MAX = 400;

/** `theirs`: a `Yours:` line. */
export type Closing = { id: string; words: string; theirs?: true };

const settledIn = (line: string): Closing | null => {
  const [, , mark, words, id] = (line.length <= SETTLED_MAX && SETTLED.exec(line)) || [];
  if (!id || ANY_ID.test(words)) return null;
  const theirs = mark.toLowerCase() === "yours" ? { theirs: true as const } : {};
  return { id: id.toLowerCase(), words, ...theirs };
};

type Settling = { closed: Closing[]; text: string };

const settledAtEnd = (text: string): Settling => {
  const lines = text.trimEnd().split("\n");
  const closed: Closing[] = [];
  const wrong: string[] = [];
  let end = lines.length;
  for (; end > 0; end--) {
    const line = lines[end - 1].replace(/\r$/, "");
    const found = settledIn(line);
    if (found) closed.unshift(found);
    else if (SETTLED_START.test(line)) wrong.unshift(line);
    else if (line.trim()) break;
  }
  const above = lines.slice(0, end);
  // In a code block that never ends, or in the paragraph of a quote.
  const fences = above.filter((line) => /^\s*(?:`{3}|~{3})/.test(line)).length;
  const quote = /^\s*>/.test(above.at(-1) ?? "") && lines[end]?.trim() !== "";
  if (!closed.length || fences % 2 || quote) return { closed: [], text };
  return { closed, text: [...above, ...wrong].join("\n") };
};

/**
 * What the last lines of an answer settle, one item each, and the answer without
 * them. Each is judged by itself. Those right above a "Needs you" list count too:
 * with something new to ask, a weak model puts them there.
 */
export const takeSettled = (text: string): Settling => {
  const last = settledAtEnd(text);
  const lines = last.text.split("\n");
  const at = lines.findLastIndex(
    (line) => BARE_NEEDS_YOU.test(line) || OWN_HEADING.test(HEADING.exec(line)?.[1] ?? ""),
  );
  const above = settledAtEnd(lines.slice(0, Math.max(0, at)).join("\n"));
  return above.closed.length
    ? {
        closed: [...above.closed, ...last.closed],
        text: [above.text, "", ...lines.slice(at)].join("\n"),
      }
    : last;
};

/** `text` with a line break before each item, and none elsewhere. */
const itemLines = (text: string): string =>
  text
    .split("\n")
    .map((line) => {
      const bullet = BULLET.exec(line);
      return bullet ? `\n${bullet[2]}` : ` ${line}`;
    })
    .join("")
    .replace(/[^\S\n]+/g, " ");

/** A text that ends so has its last item whole, as far as anybody can tell; so it has when the rest starts with a line break. */
const ENDED = /(?:\n[ \t]*|[.?!…)\]][*_`"'”’]*[ \t]*)$/;

/** Whether `rest` goes on in the middle of the line at which `text` was cut. */
const completes = (text: string, rest: string): boolean => {
  const [line] = rest.split("\n", 1);
  if (!line.trim() || /^\s*Continu/.test(line)) return false;
  if (levelOf(line) || HEADING.test(line) || (/^\S/.test(line) && BULLET.test(line))) return false;
  // A capital right behind a letter begins something else.
  return !/^\p{Lu}/u.test(line) || !/[\p{L}\p{N}]$/u.test(text);
};

/**
 * An answer that the token limit cut and the one that goes on, as one text; as
 * two when the second starts a list anew. The item at the cut is kept when it
 * ended there or the second completes it. Else it is left out: the second says
 * it from its start, or nobody knows how it goes on (`lost`).
 */
export const continued = (text: string, rest: string): { texts: string[]; lost: boolean } => {
  const [list, before] = [readList(rest), readList(text)];
  const anew = list !== null && (list.own || !before?.own);
  const lines = text.split("\n");
  const last = lines.findLastIndex((line) => BULLET.test(line));
  const tail = lines.slice(Math.max(last, 0));
  const inItem = before !== null && last >= 0 && tail.every((line) => line.trim());
  const goesOn = !anew && completes(text, rest);
  if (goesOn || (!inItem && !anew)) {
    const apart = !goesOn && !text.endsWith("\n");
    return { texts: [text + (apart ? "\n" : "") + rest], lost: false };
  }
  const part = itemLines(tail.join("\n")).trim();
  const items = itemLines(rest).replace(/^[^\n]*/, "");
  const said =
    inItem && part && (anew ? items.includes(`\n${part}`) : items.startsWith(`\n${part}`));
  const lost = inItem && !said && !ENDED.test(text) && !/^[ \t]*\n/.test(rest);
  const start = said || lost ? lines.slice(0, last).join("\n") : text;
  // Without an item of its own the rest is no list, only what follows one.
  return anew || (lost && !items)
    ? { texts: [start, rest], lost }
    : { texts: [`${start}\n\n${rest}`], lost };
};

/** Whether the answer says of the whole that nothing waits for the person. */
export const saysNothing = (text: string): boolean =>
  NOTHING_WAITS.test(
    [...spoken(text)]
      .filter((line) => typeof line === "string")
      .join("\n")
      .replace(QUOTED, "…"),
  );

/** The sentences that ask the person something: an open question near the end, or "needs your OK". */
export const readSentences = (text: string, mask = same): Ask[] => {
  const lines = [...spoken(text)].filter((line) => typeof line === "string");
  const quiet = NOTHING_WAITS.test(lines.join("\n").replace(QUOTED, "…"));
  const paragraphs = lines
    // "**Needs you**: nothing" is no ask; with asks under it, readList has them.
    .filter((line) => !HEADING.test(line) && !BARE_NEEDS_YOU.test(line))
    .join("\n")
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.trim());
  return paragraphs.flatMap((paragraph, at) =>
    sentences(paragraph)
      .filter((sentence) => asking(sentence, at >= paragraphs.length - 3, quiet))
      .map((sentence) => askOf(mask(sentence.replace(BULLET, "$2")))),
  );
};
