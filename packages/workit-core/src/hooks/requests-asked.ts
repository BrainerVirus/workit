// The reply to an answer that asked for something (docs/specs/requests.md, rule
// 9): what may be the password, the code or the key is cut out of it, and the
// rest is read. In doubt nothing of it is: a doubtful value is never sent, and
// `workit requests --review` names the message that was held back.
import { anyOf, asWord, isListedWord, looksSecret } from "../forge/redact";
import { PASTED } from "./requests-proof";

/** Stands where a possible value was; a quote never goes over it (`hasGap`). */
const CUT = "[...]";

/** What is no word of the person. */
const MARKS = /\[(?:pasted text|\.\.\.|REDACTED(?: PRIVATE KEY)?|e-mail)\]/gu;
const tokensOf = (text: string): string[] =>
  text.replace(MARKS, " ").match(/\S*[\p{L}\p{N}]\S*/gu) ?? [];
const plain = (token: string): string =>
  token
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();

const COUNTED =
  anyOf(`zero one two three four five six seven eight nine cero uno dos tres cuatro cinco seis siete ocho
  nueve um dois duas quatro sete oito nove oh double doble`);
/** "482 913", "4 8 2 9", "four eight two", "a b c d"; not the version "2.4.0". */
const IN_PIECES = [
  /(?<![\p{L}\p{N}]|\d\.)(?!\d\.\d{1,2}(?![\p{L}\p{N}.])|\d\.\d\.\d(?![\p{L}\p{N}.]))\d+(?:[ .\-–_/]+\d+)+(?![\p{L}\p{N}])/gu,
  new RegExp(
    String.raw`(?<![\p{L}\p{N}])${COUNTED}(?:[ ,.-]+${COUNTED}){2,}(?![\p{L}\p{N}])`,
    "giu",
  ),
  /(?<![\p{L}\p{N}]|\d\.)(?!\d\.\d\.\d(?![\p{L}\p{N}.]))[\p{L}\p{N}](?:[ ,.-]+[\p{L}\p{N}]){2,}(?![\p{L}\p{N}])/gu,
];
const cutPieces = (text: string): string =>
  IN_PIECES.reduce((left, form) => left.replace(form, CUT), text);

/** Digits, capitals or signs as a code has them. */
const looksLikeCode = (token: string): boolean =>
  /\d{4}|^\d{3}$|^\p{Lu}{4,}$/u.test(token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")) ||
  /^[^\p{L}\p{N}]*(?=[\p{Lu}\d-]*\d)(?=[\p{Lu}\d-]*\p{Lu})[\p{Lu}\d-]{4,}[^\p{L}\p{N}]*$/u.test(
    token,
  );
const isMixed = (token: string): boolean =>
  /^(?=.*\p{L})(?=.*\d)[\p{L}\d-]{5,}[.,;:]?$/u.test(token);
/** Any word that no sentence has. The marks of a sentence are none of it. */
const looksOdd = (token: string): boolean => {
  const word = token.replace(/^[("'“‘«¿¡]+|[)"'”’».,;:!?]+$/gu, "").replace(/'/gu, "’");
  return looksLikeCode(token) || looksSecret(word);
};

const cutTokens = (text: string, isValue: (token: string) => boolean): string =>
  text
    .split(/(\[[^\]\n]*\]|\s+)/u)
    .map((part) => (/^(?:\s*|\[.*\])$/u.test(part) || !isValue(part) ? part : CUT))
    .join("");

/** Words of a plain yes, a no or thanks: they are left as they are. */
const SMALL = new RegExp(
  `^${anyOf(`yes yeah yep yup no nope ok okay sure done thanks thank please hi hello hey also and then but so si sim nao
  vale listo claro gracias obrigado obrigada perfecto perfeito pronto dale bueno porfa favor por tengo tenho y e pero mas tambien tambem you`)}$`,
  "u",
);
/** What a person says to the agent and to nobody else: a wish, or that something is wrong. */
const WISH = asWord(
  anyOf(`send resend skip ask cancel add make change fix remove delete show hide move rename create write open close keep stop run update replace
  sort check build deploy commit push revert undo explain look should shouldn['’]?t must mustn['’]?t want need don['’]?t
  doesn['’]?t didn['’]?t can['’]?t cannot won['’]?t isn['’]?t aren['’]?t why please instead could would
  manda env[ií]a reenv[ií]a agrega agregar a[nñ]ade a[nñ]adir haz hacer cambia cambiar arregla arreglar corrige corregir quita quitar elimina borra
  muestra mostrar oculta mueve mover renombra crea crear escribe abre cierra guarda deja actualiza reemplaza ordena revisa
  deber[ií]a deber[ií]an debe quiero necesito hace[rs]? falta puedes podr[ií]as
  adiciona adicione adicionar fa[cç]a fazer muda mude mudar arruma arrume conserta conserte corrija remova remove remover
  mostra mostre esconde esconda mova renomeia crie cria criar escreva abra fecha feche atualize troque troca verifique
  deveria deveriam deve quero preciso pode poderia`),
);
/** What comes behind it is the value: "it is gatito", "try gatito". */
const HANDS_OVER = new RegExp(
  String.raw`^(?<lead>.*?(?<![\p{L}\p{N}_])(?:(?:it|that|this|mine|here|there)(?:['’]s| is| was| are)|es|é|era|sea|seja|use|usa|try|prueba|tenta|type|enter)\s+)(?<given>.+)$`,
  "isu",
);
/** Behind it stands a value as well as a wish: "make it gatito", "make it optional". */
const EITHER = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:(?:make|set|change|changed|let|call|put|made) (?:it|that|this)(?: (?:to|be|as))?|want|like|need|quiero|quero|necesito|preciso|put|set|pon(?:le|lo|la)?|coloca|coloque|c[aá]mbia(?:lo|la) (?:a|por)|muda para)\s+(?<given>.+)$`,
  "isu",
);
const IS_LINK = /^(?<lead>.*?(?:\s(?:is|are|was|está|são)\s+|[:=]\s*))(?<given>.+)$/isu;
/** "to drag it", "the header", "a menu": what goes on so is no value. */
const GOES_ON =
  /^(?:the|an?|to|all|every|one|another|more|less|that|this|you|el|la|los|las|una?|que|o|os|as|uma?)\s+\p{L}/iu;

/** "fix it", "why do you need that". */
const POINTS = /^(?:it|them|that|this|those|one|lo|la|los|las|eso|esto|isso|isto|ele|ela)$/u;
/** What a thing of the work has before it, and a password does not: "the footer", "un menú". */
const NAMES_THING =
  /^(?:the|an?|this|these|all|every|el|la|los|las|una?|unos|unas|este|esta|del|al|o|a|os|as|uma?|do|da|dos|das|no|na)$/u;

const isKnown = (token: string): boolean => {
  const word = plain(token);
  return !word || SMALL.test(word) || isListedWord(word) || WISH.test(word);
};

/** Cuts what a clause says as a value. */
const cutGiven = (clause: string): string => {
  const cut = (form: RegExp, isPlain: (given: string) => boolean, text: string): string => {
    const { lead, given } = form.exec(text)?.groups ?? {};
    return given && !isPlain(given) ? `${lead}${CUT}` : text;
  };
  const quoted = clause.replace(/(?<![\p{L}\p{N}])(["'`“‘«])[^"'`”’»\n]+["'`”’»]/gu, CUT);
  const handed = cut(HANDS_OVER, (given) => GOES_ON.test(given), quoted);
  return cut(IS_LINK, (given) => tokensOf(given).every(isKnown), handed);
};

const mayGiveWish = (clause: string): boolean => {
  const given = EITHER.exec(clause)?.groups?.given;
  return Boolean(given && !GOES_ON.test(given) && !POINTS.test(plain(tokensOf(given)[0] ?? "")));
};

/** Whether each word that no list has follows the name of a thing: "add gatito to the page" does not. */
const namesThings = (tokens: readonly string[]): boolean =>
  tokens.every(
    (token, at) =>
      isKnown(token) ||
      tokens.slice(Math.max(0, at - 2), at).some((before) => NAMES_THING.test(plain(before))),
  );

/** What ends a clause; a value stands in one of its own, or behind a word that hands it over. */
const CLAUSE =
  /([.!?;,]+(?=\s|$)|\n+|\s+[-–—|/]+\s+|[()]|\s+(?:and|but|then|also|y|e|pero|mas|luego|depois|tambi[eé]n|tamb[eé]m)(?=\s))/iu;

type ClauseLeft = { text: string; isWish: boolean; isValue?: boolean };

/** One clause as it may be sent; null when nobody can tell. */
const clauseLeft = (clause: string, kind: "chosen" | "made"): ClauseLeft | null => {
  const own = tokensOf(clause);
  if (own.every((token) => SMALL.test(plain(token)))) return { text: clause, isWish: false };
  const space = /^\s*/u.exec(clause)![0];
  if (own.length <= 2) {
    // "gatito", "use gatito"; "fix it" is none, and "ask Ana" may be either.
    if (!WISH.test(own[0])) return { text: `${space}${CUT}`, isWish: false, isValue: true };
    return POINTS.test(plain(own[1] ?? "")) ? { text: clause, isWish: true } : null;
  }
  if (mayGiveWish(clause)) return null;
  const text = cutGiven(cutTokens(clause, looksOdd));
  const left = tokensOf(text);
  const at = left.findIndex((token) => WISH.test(token));
  const isWish = at >= 0 && left.length >= 3;
  const isPlain = left.every(isKnown);
  if (isWish) {
    // "gatito please fix it": the value may stand before what is wished, but "the chart should …".
    const before = left.slice(0, at);
    const isSubject = /^(?:the|el|la|los|las|os?|as)$/iu.test(before[0] ?? "") && at <= 4;
    if (!before.every(isKnown) && (!isSubject || !MODAL.test(left[at]))) return null;
    if (kind === "chosen" && !namesThings(left)) return null;
  } else if (!isPlain && (kind === "chosen" || own.length <= 4)) return null;
  return { text, isWish: isWish || (kind === "made" && left.length >= 5) };
};
const MODAL =
  /^(?:should|must|do|can|won|is|are|need|deber|debe|dev|hace|could|would|shouldn|mustn)/iu;

/**
 * What may be read of a reply to an answer that asked for `kind`: the text
 * without what may be the value, or null when it may be nothing else or cannot
 * be told apart.
 */
export const replyLeft = (text: string, kind: "chosen" | "made" | "code"): string | null => {
  const own = tokensOf(text);
  const pieces = cutPieces(text);
  if (kind === "code") {
    const [first] = pieces.split(CLAUSE);
    // "hunter2 and fix it", not "utf8 is what the parser should read".
    const lead = tokensOf(first).length <= 2 ? cutTokens(first, isMixed) : first;
    const left = cutTokens(lead + pieces.slice(first.length), looksLikeCode);
    const isShort = own.length <= 2 && !text.includes(PASTED);
    return isShort && (left !== text || own.some(looksOdd)) ? null : left;
  }
  if (own.length <= 2 && !own.every((token) => SMALL.test(plain(token)))) return null;
  const parts = pieces.split(CLAUSE);
  let [left, isRead, values] = ["", own.length <= 2, 0];
  for (const [nth, part] of parts.entries()) {
    // Every second one is what stands between two clauses.
    const clause = nth % 2 ? { text: part, isWish: false } : clauseLeft(part, kind);
    if (!clause) return null;
    left += clause.text;
    values += clause.isValue ? 1 : 0;
    isRead ||= clause.isWish;
  }
  // More than one short piece: some of them are wishes, and nobody would see that they were cut.
  return (isRead || left === text) && values <= 1 ? left : null;
};

/** Whether `kept` is `text` with some of it cut out. */
export const isLeftOf = (kept: string, text: string): boolean => {
  if (kept === text) return true;
  const pieces = kept.split(CUT);
  if (pieces.length < 2 || !text.startsWith(pieces[0]) || !text.endsWith(pieces.at(-1)!))
    return false;
  let at = pieces[0].length;
  for (const piece of pieces.slice(1, -1)) {
    const found = text.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return at + pieces.at(-1)!.length <= text.length;
};
