// Time spent belongs in a work item, not in the comment (#1334). This finds a
// duration the author presents as their own work ("Total time: 2h 15m",
// "trabajé 3 horas"), in English, Spanish and Portuguese. A duration that is
// content (a timeout, a build time, a date) needs no label of that kind, so it
// is not found. It feeds a warning only: a miss or a false hit refuses nothing.

const HOUR_UNIT = "(?:hours?|horas?|hrs?|hs?)(?![a-z])";
const MINUTE_UNIT = "(?:minutes?|minutos?|mins?|m)(?![a-z])";
const COUNT =
  "(?:\\d+(?:[.,]\\d+)?|(?:one|two|three|four|five|six|seven|eight|half an|an|una?|dos|tres|cuatro|cinco|seis|siete|ocho|media|uma|duas|quatro|sete|oito|meia)(?= ))";
const HOURS = `${COUNT} ?${HOUR_UNIT}(?:,? ?(?:(?:and|y|e) )?${COUNT} ?${MINUTE_UNIT})?`;
const DURATION = `(?:\\d+h\\d{2}(?![\\da-z])|${HOURS}|${COUNT} ?${MINUTE_UNIT})`;
const FILLER =
  "(?:(?:about|around|approx|aprox|roughly|almost|some|a total of|today|unos|unas|casi|cerca de|un total de|um total de|hoy|hoje|quase|umas|uns|is|was|fue|foi|de|~) ?){0,3}";
/** What may stand between a label and its value. */
const GAP = `[ :=~–—-]*${FILLER}`;

const TIME_LABEL =
  "(?:time (?:spent|worked|logged|invested)(?: total)?|(?:hours|minutes) (?:spent|worked|logged)|worked (?:hours|time)|total (?:hours|time) (?:spent|worked)|tiempo (?:total )?(?:de trabajo|dedicado|invertido|empleado|trabajado|gastado)|(?:horas|minutos) (?:dedicad|invertid|emplead|trabajad|trabalhad|investid)[oa]s|(?:horas|minutos) gast[oa]s|tempo (?:total )?(?:de trabalho|gasto|dedicado|investido|trabalhado))";
const HOURS_LABEL =
  "(?:hours (?:spent|worked|logged)|worked hours|total hours|total de horas|horas totales|horas totais|horas (?:dedicad|invertid|trabajad|trabalhad|investid)as|horas gastas)";
/** "on the parser fix", "en esta tarea": what the time went to, before a colon. */
const ON = "(?: (?:on|en|em|n[oa]|today|hoy|hoje)(?: [^:]{1,60})?(?=:))?";
const TOTAL_LABEL = "(?:total time|total effort|tiempo total|tempo total)";

const FIRST_PERSON =
  "(?:(?:^|[,(] ?|\\b(?:i|we)(?:'ve| have)? )(?:worked|spent|logged)|\\btook (?:me|us)|\\b(?:trabaje|trabajamos|se trabajaron|he trabajado|hemos trabajado|dedique|dedicamos|inverti|invertimos|(?:me|nos) (?:llevo|tomo)|trabalhei|trabalhamos|gastei|gastamos|dediquei|levei|levamos))";

const SPENT: readonly RegExp[] = [
  new RegExp(`\\b${TIME_LABEL}${ON}${GAP}${DURATION}`, "u"),
  new RegExp(`\\b${HOURS_LABEL}${ON}${GAP}\\d+(?:[.,]\\d+)?(?![\\d%])`, "u"),
  // "The total time of the job fell to 12 min" is content: the label opens the sentence.
  new RegExp(`^${TOTAL_LABEL}${GAP}${DURATION}`, "u"),
  new RegExp(`^(?:time|tiempo|tempo|total)[ :=]+(?:\\d+h\\d{2}|${HOURS})[ .]*$`, "u"),
  new RegExp(`${FIRST_PERSON} (?:on this )?(?:for )?${FILLER}${DURATION}`, "u"),
  new RegExp(
    `(?<![\\d.,])${DURATION} (?:(?:worked|spent)(?= on\\b|[ .]*$)|(?:dedicad|invertid|trabajad|trabalhad|investid)[oa]s)`,
    "u",
  ),
];
/**
 * Content under a label of time spent: a machine's time ("Total time: 12 min
 * for the test suite"), how long a bug takes to show, a total in some data.
 */
const CONTENT_TIME = new RegExp(
  `\\btook (?:me|us)\\b.* to reproduce\\b|\\b(?:llevo|tomo|levei|levamos)\\b.* reprodu[cz]ir\\b|^(?:total hours|total de horas|horas totales|horas totais)\\b.*\\d (?:in|en|em|n[oa]) |^${TOTAL_LABEL}\\b.* (?:for|of|de|del|do|da|para) (?:[a-z]+ ){0,3}(?:build|suite|tests?|pipeline|job|query|request|deploy(?:ment)?|download|compilacion|consulta|despliegue|pruebas|testes|compilacao|implantacao)\\b|\\b${TIME_LABEL} on (?:[a-z]+ ){0,2}(?:gc|garbage|locks?|io|startup)\\b`,
  "u",
);
const LABEL_ONLY = new RegExp(`^(?:${TIME_LABEL}|${HOURS_LABEL}|${TOTAL_LABEL})[ :]*$`, "u");

/** The author's own prose, line by line: no code, no quote, no markup. */
function proseLines(markdown: string): string[] {
  const lines: string[] = [];
  let fence: string | null = null;
  let quoted = false;
  let blank = true;
  let indented = false;
  for (const line of markdown.split(/\r?\n/u)) {
    const mark = /^\s*(?:>\s*)*(?:[-*+] +)?(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence !== null) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = null;
      continue;
    }
    if (mark) {
      fence = mark[1];
      continue;
    }
    if (!line.trim()) {
      blank = true;
      quoted = false;
      continue;
    }
    // A quote runs on through its paragraph's unmarked lines.
    quoted ||= /^\s*(?:[-*+] +)?>/u.test(line);
    indented = /^(?: {4}|\t)(?!\s*(?:[-*+]|\d+[.)]) )/u.test(line) && (blank || indented);
    blank = false;
    if (!quoted && !indented) lines.push(line);
  }
  return (
    lines
      .join("\n")
      // Each span stops at its own opener, so a long run of unmatched ones stays linear.
      .replace(/(?<!`)(`+)(?!`)[^`]+\1(?!`)/gu, " ")
      .replace(/"[^"\n]*"|“[^“”\n]*”|«[^«»\n]*»/gu, " ")
      .split("\n")
  );
}

const plain = (line: string): string =>
  line
    .replace(/[*_|#()]+|\p{Extended_Pictographic}\uFE0F?/gu, " ")
    .replace(/\b(approx|aprox)\./giu, "$1")
    .replace(/^\s*(?:[-+]|\d+[.)])\s+/u, "")
    .replace(/\s+/gu, " ")
    .trim();

/** Lower case without accents, for matching only. */
const folded = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").replace(/’/gu, "'").toLowerCase();

/** The first sentence of a comment that states time spent, or null. */
export function timeSpentIn(markdown: string): string | null {
  const lines = proseLines(markdown)
    .map(plain)
    .filter((line) => line);
  for (const [index, line] of lines.entries()) {
    // "## Time spent" with the value on the next line.
    const whole = LABEL_ONLY.test(folded(line)) ? `${line} ${lines[index + 1] ?? ""}` : line;
    for (const sentence of whole.split(/(?<=[.;!?]) /u)) {
      const text = folded(sentence);
      if (SPENT.some((shape) => shape.test(text)) && !CONTENT_TIME.test(text))
        return sentence.trim();
    }
  }
  return null;
}
