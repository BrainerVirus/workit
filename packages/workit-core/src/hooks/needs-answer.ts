// Whether what the person wrote on a quoted question answers it (docs/specs/say-once.md, rule 4).
// In doubt it does not: the question stays, and the agent, which reads the words, settles it. So a
// word or a language that these lists lack costs one line of the agent's, never a question.
import { NOT_YET } from "../needs-rules";

const words = (list: string): string => `(?<!\\p{L})(?:${list})(?!\\p{L})`;

/** They put it off, or do not understand it. "After the tide fix" and "wait for the tide fix" are answers. */
const PUT_OFF = new RegExp(
  words(
    [
      NOT_YET,
      "later|not now|maybe|no idea|hold on|wait(?! for)|explain|(?:one|a) (?:moment|minute|second|sec)",
      "(?:let me|to|i['’]?ll) think|think (?:about|it over)",
      "(?:don['’]?t|do not|didn['’]?t|did not) (?:understand|get|know)",
      "luego(?! de)|despu[eé]s(?! de)|m[aá]s (?:tarde|adelante)|ahora no|tal vez|qui[zs][aá]s?|un momento",
      "d[eé]jame|pensar(?:lo|la|melo)?|lo pienso|espera(?! a)|no (?:lo |la )?(?:entiendo|entend[ií]|sé)",
      "expl[ií]ca(?:me|lo|la|melo|mela)?|expl[ií]que",
      "depois(?! d[eoa])|mais tarde|agora não|talvez|um momento|deix[ae](?:-me| eu)|não (?:entendi|entendo|sei)",
    ].join("|"),
  ),
  "iu",
);

/** An answer whatever follows. */
const CLEAR =
  "yes|yeah|yep|yup|do it|go ahead|agreed|approved|sí|adelante|hazlo|de acuerdo|de acordo|\u{1F44D}|✅";
/** An answer alone or before a sign: "No funciona la puerta" and "Dale wrote" begin so too. */
const SHORT =
  "ok|okay|okey|no|nope|go|sure|fine|si|dale|vale|claro|perfecto|sim|não|nao|pode|claro que sí|perfeito";
const ANSWERS = new RegExp(
  `^[\\s"'“¡]*(?:(?:${SHORT})[\\s,.!]+)*(?:(?:${CLEAR})(?!\\p{L})|(?:${SHORT})\\s*(?:$|[,.!;:\\n—–]))`,
  "iu",
);

/** A question back is none. */
export const isAnswer = (text: string): boolean =>
  text.trim() !== "" && !/[?？][\s"'”’)*_]*$/u.test(text) && !PUT_OFF.test(text);

/** The same for a message beside a quote, which may be about something else: it has to begin with a clear answer. */
export const isClearAnswer = (text: string): boolean => isAnswer(text) && ANSWERS.test(text);
