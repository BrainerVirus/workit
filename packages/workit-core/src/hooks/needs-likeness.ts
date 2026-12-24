// Whether two asks of an agent are one question in other words
// (docs/specs/catch-up.md). Strict: a wrong yes would melt two questions into
// one, a wrong no only shows one twice. Measured on real lists: what left one
// list and what came with the next, and what stood side by side.

/** Words that say nothing about what is asked, in the three languages. */
const QUIET = new Set(
  (
    "a an the this that these those it its it's of to in on at by for from with as is are be been was were do does did has have had " +
    "i i'm i'll i'd me my we us our you you'd you'll your yours he she they them their and or but so if then than too also just only still now today " +
    "once when whenever while what which who how there here please ok okay yes no not don't can could may might shall should would will want like let " +
    "tell say know need needs ready go any all both each one some such same about again " +
    "el la los las lo un una unos unas de del al en con por para que qué se es son y o u si no te ti tu tus su sus mi mis me yo ya más favor puedo podemos " +
    "debo quieres ahora hoy cuando este esta esto ese esa eso " +
    "os as um uma do da dos das no na nos nas em com ao à e ou você seu sua meu minha posso devo quer agora hoje quando isso isto esse essa"
  ).split(" "),
);

/** Words of one line exclude each other: a question with one is not the question with another. */
const APART = [
  "with without",
  "before after",
  "old new",
  "first second third last next",
  "left right",
  "light dark",
  "public private",
  "major minor patch",
  "nightly staging production",
  "local remote",
  // "don't"
  "not never don no nunca não",
  "keep mantener conservar manter",
  "delete remove clear drop borrar eliminar quitar apagar remover",
  "merge land mergear fusionar",
  "close cerrar fechar",
  "open abrir",
  "draft redactar rascunhar",
  "post send enviar",
  "publish release ship tag publicar lanzar lançar",
  "deploy desplegar implantar",
  "revert undo revertir reverter",
  "enable activate activar ativar",
  "disable deactivate desactivar desativar",
  "add agregar añadir adicionar",
  "create crear criar",
  "start begin empezar iniciar começar",
  "stop pause parar detener",
  "accept approve aceptar aprobar aceitar aprovar",
  "reject decline rechazar rejeitar",
  "upgrade update actualizar atualizar",
  "downgrade",
  "install instalar",
  "uninstall desinstalar",
  "rename renombrar renomear",
  "move mover",
  "buy comprar",
  "sell vender",
];

const stemOf = (word: string): string =>
  word.length > 4 ? word.replace(/(?:ing|ed|es|s|e)$/u, "") : word.replace(/s$/u, "");

/** The line of `APART` of each word; the adjectives and the verbs are apart by themselves. */
const LINE = new Map(
  APART.flatMap((line, at) =>
    line.split(" ").map((word) => [stemOf(word), at < 10 ? `${at}:${word}` : `do:${at}`] as const),
  ),
);

/** `name`: a number, a version, a path, a code or a word with a capital: it says which one. */
type Word = { stem: string; name: boolean };

const wordsOf = (text: string): Word[] => {
  let start = true;
  return text
    .normalize("NFC")
    .split(/\s+/)
    .flatMap((raw): Word[] => {
      const word = raw.replace(/^[^\p{L}\p{N}#@]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/u, "");
      const first = start;
      start = /[.?!:][^\p{L}\p{N}]*$/u.test(raw);
      const low = word.toLowerCase().replaceAll("’", "'");
      const lone = /^\p{Lu}$/u.test(word) && word !== "I" && !first;
      if (!word || (QUIET.has(low) && !lone)) return [];
      const name =
        /\p{N}|[\p{L}][._/@:-]+[\p{L}]|^[#@]|\p{L}\p{Lu}/u.test(word) ||
        (!first && /^\p{Lu}/u.test(word));
      return [{ stem: name ? low : stemOf(low), name }];
    });
};

/** Of `APART`: what kind of thing a word decides, and what it decides there; small words too. */
const choices = (text: string): Map<string, Set<string>> => {
  const found = new Map<string, Set<string>>();
  for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    const [kind, choice] = LINE.get(stemOf(word))?.split(":") ?? [];
    if (kind) found.set(kind, (found.get(kind) ?? new Set()).add(choice));
  }
  return found;
};

/** Each has a member that the other lacks. */
const crossed = <T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean =>
  [...a].some((each) => !b.has(each)) && [...b].some((each) => !a.has(each));

const SAME_WORDS = 3;
const SHARE = 0.8;
const SHARE_OF_BOTH = 0.5;

/** How much `now` is the question `before` in new words, from 0 to 1; 0 as soon as anything says that they are two. */
export const likeness = (before: string, now: string): number => {
  const [a, b] = [wordsOf(before), wordsOf(now)];
  const [left, right] = [a, b].map((words) => new Set(words.map(({ stem }) => stem)));
  const both = [...left].filter((stem) => right.has(stem)).length;
  const share = (2 * both) / (left.size + right.size);
  if (both < SAME_WORDS || both / Math.min(left.size, right.size) < SHARE || share < SHARE_OF_BOTH)
    return 0;
  const names = (words: readonly Word[]) =>
    new Set(words.flatMap(({ stem, name }) => (name ? [stem] : [])));
  const [only, own] = [
    new Set([...names(a)].filter((name) => !right.has(name))),
    new Set([...names(b)].filter((name) => !left.has(name))),
  ];
  if (only.size && own.size) return 0;
  // "From A1 to B1" and "from B1 to A1"; of plain words only when there are no others.
  const all = both === left.size && both === right.size;
  const order = (words: readonly Word[], known: ReadonlySet<string>) =>
    [
      ...new Set(
        words.flatMap((word) => ((word.name || all) && known.has(word.stem) ? [word.stem] : [])),
      ),
    ].join(" ");
  if (order(a, right) !== order(b, left)) return 0;
  const [chosen, others] = [choices(before), choices(now)];
  const kinds = new Set([...chosen.keys(), ...others.keys()]);
  for (const kind of kinds) {
    const [was, is] = [chosen.get(kind) ?? new Set(), others.get(kind) ?? new Set()];
    // The same acts; of the others one may go or come.
    if (crossed(was, is) || (kind === "do" && was.size !== is.size)) return 0;
  }
  // One word in the place of another: "the docs page" and "the lab page".
  const places = (words: readonly Word[], known: ReadonlySet<string>) =>
    new Set(
      words.flatMap(({ stem }, at) =>
        known.has(stem) ? [] : [`${words[at - 1]?.stem ?? ""} _ ${words[at + 1]?.stem ?? ""}`],
      ),
    );
  const gaps = places(b, left);
  return [...places(a, right)].some((place) => gaps.has(place)) ? 0 : share;
};
