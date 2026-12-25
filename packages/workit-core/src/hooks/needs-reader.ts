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
  /** A sentence that says outright what only the person can do or give, so more than a guess. */
  firm?: true;
  /** A direct question at the end of an answer, or an item that only is "waiting on you": the person's next message is taken for its answer. */
  brief?: true;
};

/** `own`: some of it stands under "Needs you" itself; `unsure`: what a paragraph between the items asks. */
export type AskList = { asks: Ask[]; own?: true; unsure?: Ask[] };

const HEADING =
  /^\s*(?:#{1,6}\s*|\*\*|__)\W{0,20}((?:still |also )?(?:needs? (?:you|your \w+)|(?:what )?i need (?:from )?you|(?:\w+ )?(?:decisions|questions|steps|to-?dos?|choices|answers)(?: (?:that )?i(?: still)? need from| for) you|(?:still )?pending (?:for|on) you|for you|your (?:call|decision|turn)|yours to decide|still yours|for you to (?:do|decide)|preguntas para ti|necesito de ti|pendiente tuyo|te necesita|precisa de você)[^*_\n]{0,40})\W{0,20}?(?:\*\*|__)?:?/i;
/** Of these only the list that the contract asks for, which has all that is open. */
const OWN_HEADING = /(?<!\p{L})(?:needs? you|te necesita|precisa de você)(?!\p{L})/iu;
/** The contract's own heading, which a weak model may leave without its marks. */
const BARE_NEEDS_YOU = /^[\W_]{0,20}needs you[\W_]{0,20}(?:\d+[\W_]{0,20})?$/i;
/** "**Waiting on you** (in the notes):", with a mark or a colon: what stands under it is soon settled. */
const BARE_WAITS =
  /^\s*(?:(?:#{1,6}\s|\*\*|__)\W{0,6}(?:still |also )?(?:waiting|pending|open) (?:on|for) you\b[^?]{0,90}$|\W{0,6}(?:still |also )?(?:waiting|pending|open) (?:on|for) you\b[^?.!]{0,90}:\W*$)/i;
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
/** These words wait only with a step that is held beside them. */
const HOLDS =
  /\b(?:when|once|until|after|if|as soon as) you(?:'ve)? (?:approved?|say|tell me|confirm|answer|decide|give)\b/i;
const HELD =
  /\bi(?:'ll| will|'m (?:holding|not)| won't|(?: only)? \w+ (?:it|them|this|that))\b|\b(?:nothing|on hold|ready|stays?|waits?|won't)\b|^\W*no\b/i;
const NOT_ASKED =
  /(?:\b(?:nothing|no one|none|not|never|without|no)|n't)\b[^.?!,;]{0,40}\b(?:need|needs|for you|from you|waiting on you)\b|\bonly need you\b|\bask (?:you )?for your\b|\byesterday\b|\b(?:as|by|keep|kept|matched|recorded|covers?) your (?:decision|approval|ok)\b|\byour (?:decision|approval|ok) (?:is recorded|was|covered)\b|\b(?:list|section|heading|panel)\b[^.?!]{0,40}\bneeds? you\b|^\W*needs you (?:is|now|only|shows?|has|lists?)\b/i;
const ASKS =
  /\b(?:needs? (?:you\b|your (?:ok|yes|call|decision|answer|approval|input|go))|need(?:ed)? from you|wait(?:s|ing)? (?:on|for) (?:you\b|your)|pending (?:for|on) you|pending your|you(?:'ll| still)? need to|up to you|you decide\b|your .{0,30} is still pending)|(?<!\p{L})(?:(?:necesito|preciso d[ae]|esper(?:o|ando)|aguard(?:o|ando)|falta) (?:a )?(?:tu|sua|su)(?!\p{L})|(?<!\b(?:no|não) )(?:necesito|preciso) que )/iu;
/** Said outright: it stays an ask also where the answer says that nothing waits. */
const ORDER =
  /\bi (?:still |also )?need your?\b|(?<!\p{L})(?:necesito (?:que|tu)|preciso (?:que|d[ae] sua))(?!\p{L})/iu;
/** "I need your OK", "waiting for you": said outright, and no question that may be answered by the way. */
const NEEDS =
  /\b(?:needs? (?:you\b|your (?:ok|yes|call|decision|answer|approval|input|go))|need(?:ed)? from you|(?:i|we)(?: still| also)? need your|wait(?:s|ing)? (?:on|for) (?:you\b|your)|pending (?:for|on) you|pending your|your .{0,30} is still pending|you(?:'ll| still)? need to)/iu;
/** "**Decision for you:** …": one, and all that its paragraph says is about it. */
const ONE =
  /^\s*(?:[-*+•]\s+)?(?:#{1,6}\s|\*\*|__)?\W{0,6}(?:an? |one |the |last )?(?:question|decision|choice|step) for you\b[^:?.!]{0,20}(?::[\s*_]*|[*_]{2}[\s*_]*|$)/iu;
/** A question that an answer puts to itself, to go on with what it says. */
const TO_ITSELF =
  /^\W*(?:(?:so|and|but|y|pero|e|mas) )?(?:why|how come|what(?:['’]s| is| was| are) (?:next|new|left|this|that|it|the)|what (?:happened|changed|went)|¿?(?:por qué|qué (?:pasó|sigue|cambió))|por que|o que (?:houve|mudou))(?!\p{L})/iu;
/** The answer gives the answer itself: "Can we skip it? No, …". */
const ITSELF = /^\W*(?:yes|no|nope|not|because|the answer|sí|porque|sim|não)(?!\p{L})/iu;
/** A question that is put to the person by its own words; any other with a sentence behind it has its answer there. */
const PUT_TO =
  /\b(?:do|did|would|will|could|can|are|have) you\b|\b(?:should|shall|can|could|may|must) (?:i|we)\b|\b(?:want|need) me\b|\bok(?:ay)? (?:to|if|with)\b|\byour (?:call|pick|choice|preference)\b|\bwhich (?:one|of)\b|(?<!\p{L})(?:quieres|prefieres|puedes|podrías|necesitas|te parece|puedo|podemos|debo|debemos|cuál de|(?:você )?(?:quer|prefere|pode)|posso|devo|devemos|qual d[aeo]s?)(?!\p{L})/iu;
/** "¿Lo publico?", "Abro o PR?": of what the agent itself would do. */
const OF_ITSELF =
  /^\W*(?:(?:y|e|ou?) )?(?:(?:l[oa]s?|te|se|[oa]s?|eu|yo) )?(?!(?:c[oó]mo|cu[aá]ndo|cu[aá]nto|quando|quanto|es[ot]o|is[st]o|todo|tudo|who|two|also|zero)(?!\p{L}))\p{L}{2,}o(?!\p{L})/iu;
/** "Blue or green?", but not "Is it on or off?". */
const EITHER =
  /^\W*(?!(?:is|are|was|were|does|did|has|had|who|what|why|how|when|where|es|está|c[oó]mo|qu[eé]|qui[eé]n|quem|cu[aá]ndo|quando|d[oó]nde|onde|é|são)(?!\p{L}))(?:[^?]*(?<!\p{L})(?:or|ou)(?!\p{L})|[^?¿]*¿[^?]* o )/iu;
/** The agent's own view of its question is no answer to it. */
const ADVICE =
  /^\W*(?:i(?:['’]d|['’]ll| would| recommend| suggest| lean| can)\b|my \p{L}+|recommended|(?:te )?recomiendo|yo |mi \p{L}+|(?:eu )?recomendo|eu |minha )/iu;
/** Said at the end of an answer out of politeness. */
const POLITE = new RegExp(
  String.raw`^\W*(?:(?:is there )?anything else(?: (?:i can|you|for|to)\b.{0,40})?|(?:does|did|do|is|was) (?:that|this|it|you)(?: all)? (?:help(?:ful)?|makes? sense|clear|answer (?:it|that|your question))(?: (?:to you|for you|now|so far))?|makes? sense|clear(?: so far)?|(?:do you have )?any (?:other |more )?questions(?: so far)?|(?:hay |necesitas |quieres )?algo m[aá]s.{0,30}|(?:es[ot]o )?(?:te )?(?:ayuda|sirve|tiene sentido|qued[ao] claro)|(?:tienes )?alguna (?:otra )?(?:duda|pregunta)|(?:precisa de )?mais alguma coisa.{0,30}|(?:isso )?(?:te )?(?:ajuda|ajudou|faz sentido|ficou claro)|(?:tem )?alguma (?:outra )?(?:dúvida|pergunta))\W*$`,
  "iu",
);
/** "Tell me which one you prefer.": a question without its mark; "tell me if anything breaks" is none. */
const TELL =
  /(?:^|[,;:.—–-]|(?<!\p{L})(?:please|just|then|and|so|or|y|e|ou) )\W{0,4}(?:(?:tell me|let me know) (?:which|whether|what (?:you(?:['’]d)? (?:want|prefer|decide|choose|like)|to)|when (?:you|to|i)|how you|if (?:i should|you(?:['’]d| would)? (?:want|prefer|like|rather|agree)))|say (?:the word|go|yes|when)|(?:d[ií]me|av[ií]same|me (?:diga|diz|avise)|diga-me) (?:cu[aá]l(?:es)?|qu[eé] (?:prefieres|quieres|hago|hacemos)|si (?:quieres|prefieres|l[oa]s? |te parece)|c[oó]mo (?:quieres|prefieres)|cu[aá]ndo|qua(?:l|is)|o que (?:prefere|quer)|se (?:quer|prefere|você|devo)|como (?:quer|prefere)|quando))(?!\p{L})/iu;
const TELL_LATER =
  /(?<!\p{L})(?:anything|more|other|else|any|algo m[aá]s|otr[oa]|m[aá]s|mais|outr[oa]|algum)(?!\p{L})/iu;
/** Of the sentence before a list of questions: they are for the person, or only told of. */
const FOR_PERSON =
  /(?<!\p{L})(?:questions?|decid\p{L}*|decisions?|choose|choices?|settle|open|confirm|need|left|before|you|your|preguntas?|dudas?|decisi\p{L}+|elegir|faltan?|necesito|antes|ti|perguntas?|dúvidas?|decis\p{L}+|escolher|preciso|você)(?!\p{L})/iu;
const TOLD_OF =
  /(?<!\p{L})(?:asked|answer(?:s|ed)|fixed|faq|readme|docs?|covers?|respondid[oa]s?|preguntó|perguntou|resuelt[oa]s?)(?!\p{L})/iu;
/** "Branch: `fix/a`, head `abc`": facts below the last words. */
const FOOTER =
  /^\W*(?:(?:branch|head|pr|mr|commits?|sha|ci|checks?|worktree|links?|url|files?|logs?|evidence|rama|enlaces?|archivos?|ramo|arquivos?)\b[^:?]{0,20}:|https?:\/\/\S+\W*$)/iu;
/** "If you want, …", "If the VPN drops, …": of a case that may never come. What waits for the person's word is none (`HOLDS`). */
const IN_CASE = /^\W*(?:if|si|se|caso)(?!\p{L})/iu;
/** "For tomorrow, waiting for you:": names what stands below it and asks nothing itself, unless it is an order. */
const ONLY_NAMES =
  /^(?!\W*(?:please|you(?:['’]ll| will)? (?:still )?need to|necesito que|preciso que|tienes que|você (?:precisa|tem que))(?!\p{L}))[^]*:[\s*_]*$/iu;
/** An offer is no item, even where the agent lists it. */
const OFFERS =
  /^\W*(?:if you(?:['’]d| would)? (?:want|like|prefer|wish)|si (?:quieres|prefieres|deseas)|se (?:você )?(?:quiser|preferir|desejar))(?!\p{L})/iu;
const isNoAsk = (said: string): boolean =>
  ONLY_NAMES.test(said) || (IN_CASE.test(said) && !HOLDS.test(said) && !said.endsWith("?"));
/** What the person can do with something that lies ready. */
const TASKS =
  "(?:read|review|check|run|do|try|test|open|watch|listen|look|merge|send|upload|post|publish|paste|sign|confirm|approve|decide|choose|pick|answer|fill)";
/** What is to come is no step yet: "I'll have it ready for your OK". */
const TO_COME = /\b(?:will|can(?!['’]t|not)|could|would|should|might|once)\b|['’]ll\b/i;
/** Of the words after "you need to", these are no step: "something you need to know". */
const NO_STEP = /\b(?:something|anything|everything|what|case|things?) you(?: still)? need to\b/i;
/** A step that only the person can take, though it is no question. */
const STEPS: readonly RegExp[] = [
  // "Draft the comment for your approval" is the agent's own plan.
  new RegExp(
    String.raw`\b(?:ready|here(?:['’]s| is| are)?|drafts?(?! (?:the|an?|it|that)\b)|commands?|scripts?|texts?|shown|saved|open|left|updated?|still)\b[^.?!;]{0,160}\bfor you(?:r (?:review|approval|ok|sign-off)\b| to ${TASKS}\b)`,
    "i",
  ),
  /\byour (?:(?:open|next|remaining|only|last|first|own) )?(?:task|step|part|to-?do|checkpoint|move)s?\b[^.?!:]{0,30}:\s*(?!(?:none|nothing|no|nada|ningun[oa]?|nenhuma?)\b)\S/i,
  new RegExp(
    String.raw`^\W*please (?:just )?(?:${TASKS}|restart|delete|click|use|give|attach)\b`,
    "i",
  ),
  /(?<!\p{L})(?:(?:para|a) tu (?:revisión|aprobación|visto bueno)|para que (?:lo|la|los|las) (?:revises|apruebes|leas|pruebes|veas)|te toca|tienes que|para (?:a )?sua (?:revisão|aprovação)|para você (?:revisar|aprovar|ler|testar|rodar|executar)|você (?:precisa|tem que))(?!\p{L})/iu,
];
/** Read with its clauses: "still pending, whenever you can". */
const PENDING =
  /\bpending\b[^.?!]{0,40}(?:\bon your (?:side|end|part)\b|\bwhen(?:ever)? you(?:['’]re| are| can| have)\b)/i;

/** What a sentence before a list says of its items: "I still need two choices from you:". */
const COUNTED =
  "(?:things|choices|decisions|questions|answers|points|items|steps|approvals|ones|of them|two|three|four|five|six|seven|\\d+)";
const LEADS: readonly RegExp[] = [
  new RegExp(
    String.raw`\b${COUNTED}\b[^.?!:]{0,40}?\b(?:needs? you(?:r (?:call|decision|ok|yes|answer|approval|input))?|(?:waiting|waits?) (?:on|for) you|(?:need )?from you|for you to (?:do|decide|answer)|only you (?:can|have)|(?:still )?up to you|on your side)\b`,
    "i",
  ),
  new RegExp(String.raw`\b${COUNTED} (?:are )?for you\W*$`, "i"),
  new RegExp(
    String.raw`\bi(?: still| also| only| just)? need (?:[^.?!:]{0,60}\bfrom you\b|(?:[a-z]+ )?${COUNTED}\W*$)|\bwhat i(?: still| also)? need from you\b`,
    "i",
  ),
  new RegExp(String.raw`\byou(?: still| also)? (?:need|have) to do (?:[a-z]+ )?${COUNTED}\b`, "i"),
  new RegExp(String.raw`\b(?:is|are)(?: still)? your (?:[a-z]+ )?${COUNTED}\b`, "i"),
  /(?:^|[,;.] ?)(?:please |just )?(?:tell me|dime|me diga)\W*$/iu,
  /(?<!\p{L})(?:(?:necesito|falta[n]?|espero|preciso)(?!\p{L})[^.?!:]{0,40}(?:de ti|tuy[ao]s?|tus? (?:respuestas?|decisi[oó]n(?:es)?)|de você|suas? (?:respostas?|decis(?:ão|ões)))|(?:cosas|preguntas|decisiones|pasos|coisas|perguntas|decisões|passos)(?!\p{L})[^.?!:]{0,30}(?:para ti|te esperan?|solo tú|de tu lado|para você|esperam você|só você))(?!\p{L})/iu,
];
/** Longer than this no sentence announces a list. */
const LEAD_MAX = 300;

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
  if (!quiet && HOLDS.test(said) && HELD.test(said)) return true;
  const main = said.replace(ASIDE, "");
  return (quiet ? ORDER : ASKS).test(main) && !NOT_ASKED.test(main);
};

/** Longer than this no sentence is one that a person is asked. */
const SENTENCE_MAX = 2_000;

/** `quiet`: the answer says that nothing waits. */
const asking = (sentence: string, quiet = false): boolean => {
  if (sentence.length > SENTENCE_MAX) return false;
  const said = plain(sentence.replace(BULLET, "$2").replace(QUOTED, "…"));
  return said.length > 5 && !isNoAsk(said) && states(said, quiet);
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
  const real = (item: string): boolean =>
    /\p{L}/u.test(item) && !NOTHING.test(item) && !OFFERS.test(item);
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
    sentences(paragraph).filter((sentence) => asking(sentence)),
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
 * `Settled: license is MIT [a1b2c3]`: what an answer settled, and at the end of
 * the line the id that its note gave. Only the form is read, never the words: a
 * list of words that say "still open" has no end in any language, and a question
 * that closes wrongly is lost, while one that stays is only shown again.
 */
const SETTLED = /^ {0,3}(\*\*|__|)settled(?::\1|\1:) *(\S.*?) *\[`?([0-9a-f]{6})`?\][ *_]*$/i;
const ANY_ID = /(?<![\p{L}\p{N}])[0-9a-f]{6}(?![\p{L}\p{N}])/iu;
/** A line for the person is short; a longer one is something else. */
const SETTLED_MAX = 400;

export type Closing = { id: string; words: string };

const settledIn = (line: string): Closing | null => {
  const [, , words, id] = (line.length <= SETTLED_MAX && SETTLED.exec(line)) || [];
  return id && !ANY_ID.test(words) ? { id: id.toLowerCase(), words } : null;
};

/** What the last lines of an answer settle, one item each, and the answer without them. */
export const takeSettled = (text: string): { closed: Closing[]; text: string } => {
  const lines = text.trimEnd().split("\n");
  const closed: Closing[] = [];
  let end = lines.length;
  for (; end > 0; end--) {
    const line = lines[end - 1].replace(/\r$/, "");
    const found = settledIn(line);
    if (!found && line.trim()) break;
    if (found) closed.unshift(found);
  }
  const above = lines.slice(0, end);
  // In a code block that never ends, or in the paragraph of a quote.
  const fences = above.filter((line) => /^\s*(?:`{3}|~{3})/.test(line)).length;
  const quote = /^\s*>/.test(above.at(-1) ?? "") && lines[end]?.trim() !== "";
  if (!closed.length || fences % 2 || quote) return { closed: [], text };
  return { closed, text: above.join("\n") };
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

/** A letter to somebody else, shown between two rules: what it asks is not asked of the person. */
const LETTER =
  /^\W*(?:hola|hi|hello|dear|olá|ola|buen[oa]s? \p{L}+|bo[am] \p{L}+)[^\n@]{0,30}@\S/iu;
const RULE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const withoutLetters = (lines: readonly (string | Block)[]): (string | Block)[] => {
  const rules = lines.flatMap((line, at) =>
    typeof line === "string" && RULE.test(line) ? [at] : [],
  );
  const out = new Set<number>();
  rules.forEach((from, nth) => {
    const to = rules[nth + 1];
    const first = lines
      .slice(from + 1, to)
      .find((line) => typeof line === "string" && line.trim() !== "");
    if (to !== undefined && typeof first === "string" && LETTER.test(first))
      for (let at = from + 1; at < to; at++) out.add(at);
  });
  return lines.filter((_, at) => !out.has(at));
};

type Sort = { firm: true } | { brief: true };
/** Whether the last sentence of `line` announces that what follows is for the person, and for how long. */
const leadsIn = (line: string): Sort | null => {
  if (line.length <= LEAD_MAX && BARE_WAITS.test(line)) return { brief: true };
  if (!/:[\s*_]*$/.test(line) || HEADING.test(line)) return null;
  const last = sentences(line.replace(BULLET, "$2")).at(-1) ?? "";
  if (last.length > LEAD_MAX) return null;
  const said = plain(last.replace(QUOTED, "…")).replace(/:\W*$/, "");
  const main = said.replace(ASIDE, "").trim();
  return LEADS.some((lead) => lead.test(main)) && !NOT_ASKED.test(main) ? { firm: true } : null;
};

/**
 * The lists that a sentence announces ("Two things need you:"), and the lines
 * outside of them. Such a list goes on until a paragraph or a heading follows.
 */
const ledLists = (lines: readonly (string | Block)[], mask: Mask) => {
  const asks: Ask[] = [];
  const rest: string[] = [];
  const isText = (line: string | Block | undefined): line is string => typeof line === "string";
  const indentOf = (line: string): number => line.search(/\S/);
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (!isText(line)) continue;
    const one = ONE.exec(line);
    if (one) {
      const onLine = line.slice(one[0].length);
      const from = onLine.trim()
        ? at
        : lines.findIndex((each, nth) => nth > at && !(isText(each) && !each.trim()));
      const end = lines.findIndex((each, nth) => nth > from && !(isText(each) && each.trim()));
      const to = from < 0 ? at + 1 : end < 0 ? lines.length : end;
      const words = [onLine, ...lines.slice(at + 1, to).filter(isText)].join(" ").trim();
      if (/\p{L}/u.test(words) && !NOTHING.test(words))
        asks.push({ ...askOf(mask(words)), brief: true });
      rest.push("");
      at = to - 1;
      continue;
    }
    // Only behind a sentence that announces: else each blank line looks through all after it.
    const sort = leadsIn(line);
    let next = sort
      ? lines.findIndex((each, nth) => nth > at && !(isText(each) && !each.trim()))
      : -1;
    const first = lines[next];
    // Under an item only what stands further in belongs to its sentence.
    const outer = BULLET.test(line) ? indentOf(line) : -1;
    const isItem = (each: string): boolean =>
      (BULLET.test(each) || TABLE_ROW.test(each)) && indentOf(each) > outer;
    if (!isText(first) || !isItem(first)) {
      rest.push(line);
      continue;
    }
    const listed = new Listed(null);
    let blank = false;
    for (; next < lines.length; next++) {
      const each = lines[next];
      if (!isText(each)) listed.block(each, mask);
      else {
        const over = blank ? /^\S/.test(each) : indentOf(each) <= outer;
        if (each.trim() && !isItem(each) && (levelOf(each) || over)) break;
        blank = !each.trim();
        listed.line(each);
      }
    }
    listed.end();
    asks.push(
      ...listed.items
        .filter((item) => /\p{L}/u.test(item) && !NOTHING.test(item) && !isNoAsk(plain(item)))
        .slice(0, MOST)
        .map((item) => ({ ...askOf(mask(item)), ...sort })),
    );
    // What stood before the announcing sentence on its line.
    rest.push(sentences(line).slice(0, -1).join(" "), "");
    at = next - 1;
  }
  return { asks, rest };
};

/** The items under a sentence that says that they wait for the person, in an answer without a list of its own. */
export const readLed = (text: string, mask = same): Ask[] =>
  ledLists(withoutLetters([...spoken(text)]), mask).asks;

/** Whether what was found is not said of a time to come, by the words up to it. */
const isNow = (said: string, found: RegExpExecArray | null): boolean =>
  found !== null && !TO_COME.test(said.slice(0, Math.max(0, said.indexOf(found[0]))));

const isStep = (sentence: string): boolean => {
  const said = plain(sentence.replace(BULLET, "$2").replace(QUOTED, "…"));
  if (said.length > SENTENCE_MAX || said.endsWith("?") || isNoAsk(said)) return false;
  if (PENDING.test(said)) return !NOT_ASKED.test(said);
  const main = said.replace(ASIDE, "");
  return !NOT_ASKED.test(main) && STEPS.some((step) => isNow(said, step.exec(main)));
};

const isFirm = (sentence: string): boolean => {
  const said = plain(sentence.replace(QUOTED, "…"));
  const main = said.replace(ASIDE, "");
  return (
    !said.endsWith("?") &&
    !NO_STEP.test(said) &&
    !NOT_ASKED.test(main) &&
    isNow(said, NEEDS.exec(main))
  );
};

const isQuestion = (sentence: string): boolean => /\?[_*)\s]*$/.test(sentence);

/** "The label is *Delete all files?*", "it matches https://x.io/a?": the mark belongs to what is named. */
const namesOne = (sentence: string): boolean => {
  const label = /^(.*\S)\s([*_]{1,3})(?=\S)([^*_]+)\?\2[)\s]*$/.exec(sentence);
  const [, before, , inner] = label ?? [];
  if (label) return !PUT_TO.test(before) && !(before.endsWith(":") && PUT_TO.test(inner));
  return /:\/\/\S*$/.test(sentence) && !PUT_TO.test(sentence);
};

/** The last paragraph that is more than facts such as "Branch: …", and the line before it. */
const lastParagraph = (lines: readonly string[]): { above: string; paragraph: string[] } => {
  let end = lines.length;
  for (;;) {
    end = lines.findLastIndex((line, at) => at < end && line.trim() !== "");
    const from = lines.findLastIndex((line, at) => at < end && !line.trim()) + 1;
    const paragraph = lines.slice(from, end + 1);
    if (end >= 0 && from > 0 && paragraph.every((line) => FOOTER.test(line))) {
      end = from;
      continue;
    }
    return { above: lines.slice(0, from).findLast((line) => line.trim()) ?? "", paragraph };
  }
};

/** The sentences of a paragraph, without the questions of a list that its lead only tells of ("The FAQ has:"). */
const ownSentences = (above: string, paragraph: readonly string[]): string[] => {
  let lead = above;
  return paragraph.flatMap((line) => {
    if (!BULLET.test(line)) lead = line;
    else if (/:[\s*_]*$/.test(lead) && (!FOR_PERSON.test(lead) || TOLD_OF.test(lead))) return [];
    // "1." is no sentence.
    return sentences(line.replace(/^\s*\d+[.)]\s+/, "- ")).filter(Boolean);
  });
};

/**
 * The direct questions to the person in the last paragraph of a whole answer.
 * Further up one is mostly rhetorical or settled below it. Items of a list under
 * a heading are not read again.
 */
export const readLastQuestions = (text: string, mask = same): Ask[] => {
  const lines = withoutLetters([...spoken(text)]).filter((line) => typeof line === "string");
  const { above, paragraph } = lastParagraph(lines);
  // Taken whole already.
  if (paragraph.some((line) => ONE.test(line))) return [];
  const all = ownSentences(
    above,
    paragraph.filter((line) => !TABLE_ROW.test(line)),
  );
  // What follows each one that is no question, in one pass from the end.
  const after: string[] = [];
  for (let at = all.length - 1, next = ""; at >= 0; at--) {
    after[at] = next;
    if (!isQuestion(all[at])) next = all[at];
  }
  const asks: string[] = [];
  all.forEach((sentence, at) => {
    if (sentence.length > SENTENCE_MAX) return;
    const words = sentence.replace(BULLET, "$2");
    const said = plain(words.replace(QUOTED, "…"));
    if (!isQuestion(sentence)) {
      if (TELL.test(said) && !TELL_LATER.test(said) && !/:\W*$/.test(said)) asks.push(words);
      return;
    }
    const next = after[at];
    if (said.length <= 5 || TO_ITSELF.test(said) || ITSELF.test(next) || POLITE.test(said)) return;
    if (namesOne(words)) return;
    // "Or should I …?" is the other half of the one before it.
    const half = /^\W*(?:or|o|ou)\b/i.test(said) && at > 0 && isQuestion(all[at - 1]);
    // What follows is its answer, but for its options, what else is asked and the agent's own view.
    const isAnswered =
      next !== "" && ![BULLET, ADVICE, TELL].some((each) => each.test(next)) && !half;
    if (isAnswered && ![PUT_TO, OF_ITSELF, EITHER].some((each) => each.test(said))) return;
    if (half && asks.length) asks.push(`${asks.pop()} ${words}`);
    else asks.push(words);
  });
  return asks.map((words) => ({ ...askOf(mask(words)), brief: true }));
};

/** The sentences that say that something waits for the person: "needs your OK", or a step only they can take. */
export const readSentences = (text: string, mask = same): Ask[] => {
  const lines = ledLists(withoutLetters([...spoken(text)]), mask).rest;
  const quiet = NOTHING_WAITS.test(lines.join("\n").replace(QUOTED, "…"));
  const paragraphs = lines
    // "**Needs you**: nothing" is no ask; with asks under it, readList has them.
    .filter((line) => ![HEADING, BARE_NEEDS_YOU, BARE_WAITS].some((each) => each.test(line)))
    // The names of a table's columns ask nothing.
    .filter((line, at, all) => !TABLE_ROW.test(line) || !/^\s*\|[\s|:-]+$/.test(all[at + 1] ?? ""))
    .join("\n")
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.trim());
  return paragraphs.flatMap((paragraph) =>
    sentences(paragraph).flatMap((sentence): Ask[] => {
      const step = !quiet && isStep(sentence);
      if (!step && !asking(sentence, quiet)) return [];
      const ask = askOf(mask(sentence.replace(BULLET, "$2")));
      return [step || isFirm(sentence) ? { ...ask, firm: true } : ask];
    }),
  );
};
