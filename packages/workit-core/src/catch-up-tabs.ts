// The catch-up as data for a panel with tabs (docs/specs/catch-up-panel.md), for
// a host that draws it itself: what needs the person, what they asked for, what
// goes on now and what is new. From the same state as the text, in whole
// sentences of the person's language, so that the panel's files hold no words.
import type { CatchUp } from "./catch-up";
import { pieceName, readTitle } from "./catch-up-done";
import { readLinks, type Links, type PrFact } from "./catch-up-links";
import {
  dueDay,
  elsewhereLine,
  headLine,
  newsOf,
  piecesOf,
  plain,
  runningWords,
  troubleWords,
  versionOf,
  wordingsOf,
} from "./catch-up-person";
import { clockOf, timeOf, wordsFor, type Words } from "./catch-up-words";
import { youTrackTarget } from "./core/youtrack";
import type { KeptNote } from "./catch-up-notes";
import { redactProse } from "./forge/redact";
import { twinsOf } from "./hooks/needs-likeness";
import { shortId, type OpenAsk } from "./needs-you";

type PanelLink = { label: string; url: string; help: string };
/**
 * A button of an item: it puts the item with `say` under it into the message, on a card named `card`.
 * The first one is raised, but one that takes something back (`undo`) never is.
 */
type PanelAct = { label: string; say: string; card?: string; main?: true; undo?: true };
/**
 * What the person's own click writes about an item, without a message: it waits still
 * (as `--reopen`), it is over (`--done`), or they do it themselves (`--user-does`).
 */
export type PanelDeed = "open" | "done" | "later" | "undo";
type PanelWrite = { label: string; how: PanelDeed; item: string };
export type PanelItem = {
  /** The same as long as it is about the same thing. */
  id: string;
  /** OpenCode's own signs of its todo list, `run` for what runs, `bad` for what failed. */
  sign: "open" | "work" | "done" | "bad" | "run";
  text: string;
  note?: string;
  /** Beside it: a time or a state. */
  meta?: string;
  /** Over: its words are struck through. */
  struck?: true;
  /** It only says something: no reply, not counted, and it does not roll. */
  quiet?: true;
  link?: PanelLink;
  acts?: PanelAct[];
  /** Buttons that write at once; the first one is raised. */
  does?: PanelWrite[];
  /** The session of the helper at work on it: a press on the row opens its chat. */
  chat?: string;
  /** Rows that a press on this one shows under it. */
  inside?: PanelItem[];
  /** What a quote of it has, where that is not its text and note. */
  quote?: string;
};
export type PanelTab = {
  id: "needs" | "requests" | "now" | "news";
  name: string;
  count: string;
  /** What stands there when it has no items. */
  none: string;
  items: PanelItem[];
  /** So many at first, the others behind a button that says `more`. */
  first?: number;
  more?: string;
  /** What rolls through the small bar, one after the other; `item`: the one it is about. */
  roll: { text: string; item?: string }[];
};
export type PersonTabs = {
  /** The whole sentence on the absence. */
  title: string;
  /** At the end of the bar, in a few letters: that they are just back, or away. Often there is nothing to say. */
  away: string;
  /** What a link must start with: the forge of the origin, and the issue tracker that the configuration names. */
  hosts: string[];
  /** Every name that the main button and the second one can have, so that their columns never get wider. */
  names: { main: string[]; last: string[] };
  tabs: PanelTab[];
};

/**
 * What the person wrote under a quote of a question, while the turn that reads it goes
 * on; `isAnswer`: it is one beyond doubt, so nothing else is offered for it.
 */
export type QuotedWords = { words: string; isAnswer: boolean };

/** Something the person asked for (issue #1367), and how far it is by what Workit recorded. */
export type PersonRequest = {
  id: string;
  words: string;
  state: "asked" | "planned" | "work" | "review" | "main" | "released";
  /** A line under the words. */
  note?: string;
  link?: PanelLink;
  acts?: PanelAct[];
};

const EN = {
  requests: "Your requests",
  now: "Now",
  back: (time: string) => `Back after ${time}`,
  left: (since: string, until: string | null) =>
    `Away since ${since}${until ? `, until ${until}` : ""}`,
  /** A time, with its day when that is another one than today: the days from today on, and the date. */
  when: (clock: string, days: number, date: string) =>
    days === 0 ? clock : `${{ [-1]: "yesterday", 1: "tomorrow" }[days] ?? date}, ${clock}`,
  stand: "Where things stand",
  none: {
    needs: "Nothing needs you",
    requests: "Nothing you asked for is open",
    now: "Nothing is running",
    news: "Nothing new",
  },
  earlier: (count: number) =>
    `${count} earlier ${count === 1 ? "question" : "questions"}, not asked again`,
  nothingNew: "Nothing new since you were last here",
  guess: "Maybe not a question for you",
  alsoAsked: (texts: string) => `also asked: ${texts}`,
  replied: (words: string) => `Your reply: ${words}`,
  agree: "Agree",
  agreed: "Agreed",
  agreedTo: (advice: string) => `Agreed with the recommendation: ${advice}`,
  next: (step: string) => `Next: ${step}`,
  ready: "Ready to merge",
  out: (version: string) => `${version} is released`,
  noted: (kind: string) => `Noted from the conversation: ${kind}`,
  undo: "Undo",
  undoIt: (command: string) => `Undo this: \`${command}\``,
  keep: "Keep as rule",
  keepIt: "Keep this as a rule.",
  drop: "Drop",
  dropIt: (command: string) => `Drop this note: \`${command}\``,
  more: (count: number) => `Show ${count} more`,
  notes: (count: number) => `${count} ${count === 1 ? "note" : "notes"} from this conversation`,
  still: "Still open",
  done: "Done",
  later: "Later",
  state: {
    asked: "Not started",
    planned: "Planned",
    work: "In work",
    review: "In review",
    main: "Merged",
    released: "Released",
  } satisfies Record<PersonRequest["state"], string>,
  pr: (pr: number, state: string) => `Pull request ${pr}: ${state}. Opens in the browser`,
  release: (version: string, pr: number | null) =>
    `Release ${version}${pr === null ? "" : `, with pull request ${pr}`}. Opens in the browser`,
  prState: {
    merged: "merged",
    closed: "closed",
    open: "in review",
    passing: "in review, all checks passed",
    failing: "in review, checks failed",
    pending: "in review, checks are running",
  } as Record<string, string>,
};
type TabWords = typeof EN;
const WORDS: Readonly<Record<string, TabWords>> = {
  es: {
    requests: "Tus pedidos",
    now: "Ahora",
    back: (time) => `De vuelta tras ${time}`,
    left: (since, until) => `Fuera desde ${since}${until ? `, hasta ${until}` : ""}`,
    when: (clock, days, date) =>
      days === 0
        ? `las ${clock}`
        : `${{ [-1]: "ayer", 1: "mañana" }[days] ?? `el ${date}`} a las ${clock}`,
    stand: "Cómo van las cosas",
    none: {
      needs: "Nada te espera",
      requests: "No queda nada abierto de lo que pediste",
      now: "No hay nada en curso",
      news: "Nada nuevo",
    },
    earlier: (count) =>
      count === 1
        ? "1 pregunta anterior que no se repitió"
        : `${count} preguntas anteriores que no se repitieron`,
    nothingNew: "Nada nuevo desde tu última visita",
    guess: "Quizás no es una pregunta para ti",
    alsoAsked: (texts) => `también preguntó: ${texts}`,
    replied: (said) => `Tu respuesta: ${said}`,
    agree: "De acuerdo",
    agreed: "Aceptado",
    agreedTo: (advice) => `Acepto la recomendación: ${advice}`,
    next: (step) => `Sigue: ${step}`,
    ready: "Listo para integrar",
    out: (version) => `${version} está publicada`,
    noted: (kind) => `Anotado de la conversación: ${kind}`,
    undo: "Deshacer",
    undoIt: (command) => `Deshaz esto: \`${command}\``,
    keep: "Dejar como regla",
    keepIt: "Deja esto como regla.",
    drop: "Descartar",
    dropIt: (command) => `Descarta esta nota: \`${command}\``,
    more: (count) => `Mostrar ${count} más`,
    notes: (count) => `${count} ${count === 1 ? "nota" : "notas"} de esta conversación`,
    still: "Sigue abierta",
    done: "Listo",
    later: "Más tarde",
    state: {
      asked: "Sin empezar",
      planned: "Planeado",
      work: "En curso",
      review: "En revisión",
      main: "Integrado",
      released: "Publicado",
    },
    pr: (pr, state) => `Pull request ${pr}: ${state}. Se abre en el navegador`,
    release: (version, pr) =>
      `Versión ${version}${pr === null ? "" : `, con el pull request ${pr}`}. Se abre en el navegador`,
    prState: {
      merged: "integrado",
      closed: "cerrado",
      open: "en revisión",
      passing: "en revisión, todo pasó",
      failing: "en revisión, algo falló",
      pending: "en revisión, las comprobaciones están corriendo",
    },
  },
  pt: {
    requests: "Seus pedidos",
    now: "Agora",
    back: (time) => `De volta após ${time}`,
    left: (since, until) => `Fora desde ${since}${until ? `, até ${until}` : ""}`,
    when: (clock, days, date) =>
      days === 0 ? `as ${clock}` : `${{ [-1]: "ontem", 1: "amanhã" }[days] ?? date} às ${clock}`,
    stand: "Como estão as coisas",
    none: {
      needs: "Nada espera por você",
      requests: "Nada do que você pediu está em aberto",
      now: "Não há nada em curso",
      news: "Nada novo",
    },
    earlier: (count) =>
      count === 1
        ? "1 pergunta anterior que não se repetiu"
        : `${count} perguntas anteriores que não se repetiram`,
    nothingNew: "Nada de novo desde a sua última visita",
    guess: "Talvez não seja uma pergunta para você",
    alsoAsked: (texts) => `também perguntou: ${texts}`,
    replied: (said) => `Sua resposta: ${said}`,
    agree: "De acordo",
    agreed: "Aceito",
    agreedTo: (advice) => `Aceito a recomendação: ${advice}`,
    next: (step) => `A seguir: ${step}`,
    ready: "Pronto para integrar",
    out: (version) => `${version} foi publicada`,
    noted: (kind) => `Anotado da conversa: ${kind}`,
    undo: "Desfazer",
    undoIt: (command) => `Desfaça isto: \`${command}\``,
    keep: "Manter como regra",
    keepIt: "Mantenha isto como regra.",
    drop: "Descartar",
    dropIt: (command) => `Descarte esta nota: \`${command}\``,
    more: (count) => `Mostrar mais ${count}`,
    notes: (count) => `${count} ${count === 1 ? "nota" : "notas"} desta conversa`,
    still: "Continua aberta",
    done: "Pronto",
    later: "Mais tarde",
    state: {
      asked: "Não iniciado",
      planned: "Planejado",
      work: "Em curso",
      review: "Em revisão",
      main: "Integrado",
      released: "Publicado",
    },
    pr: (pr, state) => `Pull request ${pr}: ${state}. Abre no navegador`,
    release: (version, pr) =>
      `Versão ${version}${pr === null ? "" : `, com o pull request ${pr}`}. Abre no navegador`,
    prState: {
      merged: "integrado",
      closed: "fechado",
      open: "em revisão",
      passing: "em revisão, tudo passou",
      failing: "em revisão, algo falhou",
      pending: "em revisão, as verificações estão rodando",
    },
  },
};

/** The panel shows each text whole when the person wants it, so as a rule none is cut here. */
const MAX_PANEL_BYTES = 48_000;
/** Items in a tab and letters in a text; the next step when all of it is over the bytes. */
const ROOMS = [
  [30, 1000],
  [15, 500],
  [8, 300],
  [4, 160],
  [2, 80],
] as const;
/** So many texts of a tab roll through the small bar, of so many letters. */
const MAX_ROLL = { needs: 5, now: 3, news: 3 } as const;
const ROLL_LETTERS = 200;
/** Of what is over, so many requests stand there at first. */
const OVER_AT_FIRST = 2;
/** With nothing new, so many of the things done before stand there at first. */
const DONE_AT_FIRST = 4;

const SIGNS = {
  asked: "open",
  planned: "open",
  work: "work",
  review: "work",
  main: "done",
  released: "done",
} as const satisfies Record<PersonRequest["state"], PanelItem["sign"]>;

type Context = {
  state: CatchUp;
  words: Words;
  own: TabWords;
  links: Links;
  letters: number;
  locale: string;
  /** The session whose panel it is: only what that one asked gets a button that writes. */
  here?: string;
  quoted?: ReadonlyMap<string, QuotedWords>;
};

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const prState = ({ state, checks }: PrFact, own: TabWords): string =>
  own.prState[state === "open" && checks ? checks : state] ?? own.prState[state];

/** A branch in words; a slice or an issue as it is. */
const pieceWords = (piece: string): string =>
  piece.includes("/") ? (pieceName(piece) ?? piece) : piece;

const prLink = (pr: number | null, { links, own }: Context): { link?: PanelLink } => {
  const found = pr === null ? null : links.pr(pr);
  if (!found) return {};
  const help = own.pr(found.fact.pr, prState(found.fact, own));
  return { link: { label: `#${found.fact.pr}`, url: found.url, help } };
};

const releaseLink = (
  tag: string,
  url: string | null,
  pr: number | null,
  own: TabWords,
): { link?: PanelLink } => {
  const label = versionOf(tag);
  return url ? { link: { label, url, help: own.release(label, pr) } } : {};
};

/**
 * What **Agree** says of a row, under the words of its first question: with their
 * ids Workit knows what to close when the message arrives (`agreedIn`).
 */
const agreeSay = (
  [ask, ...others]: readonly OpenAsk[],
  advice: string,
  wordings: ReadonlyMap<OpenAsk, string>,
  own: TabWords,
): string =>
  [
    `${own.agreedTo(advice)} [${shortId(ask)}]`,
    ...others.map((each) => `${wordings.get(each)} [${shortId(each)}]`),
  ].join("\n");

/**
 * The row that a sent card says yes to, by its title and its text: only when the
 * panel would put exactly this text on it for `asks`, the open ones of a session.
 * So nothing closes that changed meanwhile, nor by a text that the person changed.
 * Where the panel cut it, a change behind the cut would not show: then nothing.
 */
export const agreedIn = (title: string, text: string, asks: readonly OpenAsk[]): OpenAsk[] => {
  const own = [EN, ...Object.values(WORDS)].find((each) => title.startsWith(`${each.agreed} · `));
  if (!own) return [];
  for (const [, letters] of ROOMS) {
    const wordings = wordingsOf(asks, letters);
    for (const row of twinsOf(asks)) {
      const [{ recommend }] = row;
      const advice = recommend && plain(recommend, letters);
      if (!advice || text !== `${wordings.get(row[0])}\n${agreeSay(row, advice, wordings, own)}`)
        continue;
      const isHidden =
        advice !== plain(recommend, Number.POSITIVE_INFINITY) ||
        row.some(
          (ask) => ask.before && wordings.get(ask) !== plain(ask.text, Number.POSITIVE_INFINITY),
        );
      return isHidden ? [] : row;
    }
  }
  return [];
};

/** The local day of a time. */
const dayOf = (at: string): string => dueDay(new Date(Date.parse(at) + 1).toISOString());

const lastAskedAt = ({ saidAt, at }: OpenAsk): string => saidAt ?? at;

/**
 * The questions that the agent listed for the person and did not ask again, the newest
 * first. A guess from the text of an answer is none: often it is a piece of a sentence.
 */
export const earlierAsks = ({ expired, settled }: Pick<CatchUp, "expired" | "settled">) =>
  [...expired.filter(({ answered }) => answered), ...settled]
    .filter(({ via }) => via !== "text")
    .toSorted((a, b) => (lastAskedAt(b) ?? "").localeCompare(lastAskedAt(a) ?? ""));

/** What a click may write about `ask` from the panel of `here`; nothing for what another session asked. */
export const deedsFor = (
  state: Pick<CatchUp, "expired" | "settled" | "needsYou">,
  here: string,
  item: string,
): { ask: OpenAsk; hows: Exclude<PanelDeed, "undo">[] } | null => {
  const isIt = (ask: OpenAsk): boolean => ask.item === item && ask.session === here;
  const earlier = earlierAsks(state).find(isIt);
  if (earlier) return { ask: earlier, hows: ["open", "done"] };
  // The person said that they do it by a day, and it came back for that.
  const own = state.needsYou.find((ask) => isIt(ask) && ask.due !== undefined);
  return own ? { ask: own, hows: ["done", "later"] } : null;
};

const writesFor = (item: string, { state, own, here }: Context): { does?: PanelWrite[] } => {
  const found = here === undefined ? null : deedsFor(state, here, item);
  const names = { open: own.still, done: own.done, later: own.later };
  return found ? { does: found.hows.map((how) => ({ label: names[how], how, item })) } : {};
};

/** Another day in few letters: "Dec 24", "24 dic", "24 dez". */
const dayWords = (at: string, locale: string): string =>
  new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" })
    .format(new Date(at))
    .replace(" de ", " ")
    .replace(".", "");

/** One row for them all, closed at first. */
const earlierRow = (context: Context, max: number): PanelItem[] => {
  const { state, own, letters, locale } = context;
  const asks = earlierAsks(state);
  const when = (at: string): string =>
    new Date(at).toDateString() === new Date(state.now).toDateString()
      ? clockOf(at)
      : dayWords(at, locale);
  return asks.length
    ? [
        {
          id: "hidden",
          sign: "open",
          text: own.earlier(asks.length),
          quiet: true,
          inside: asks.slice(0, max).map((ask) => ({
            // Open again it is another row, in the list above.
            id: `earlier-${ask.item}`,
            sign: "open",
            text: plain(ask.text, letters),
            ...(ask.recommend ? { note: plain(ask.recommend, letters) } : {}),
            ...(lastAskedAt(ask) ? { meta: when(lastAskedAt(ask)) } : {}),
            ...writesFor(ask.item, context),
          })),
        },
      ]
    : [];
};

/**
 * The rows of the text (`twinsOf`). A row has one answer, about its newest words
 * and recommendation: Agree and a quote name each of its questions with its id.
 */
const needsItems = (context: Context): PanelItem[] => {
  const { state, words, own, letters, quoted } = context;
  const wordings = wordingsOf(state.needsYou, letters);
  const adviceOf = ({ recommend }: OpenAsk) => recommend && plain(recommend, letters);
  return twinsOf(state.needsYou).map((row) => {
    const [ask, ...others] = row;
    const { item, via, piece } = ask;
    const advice = adviceOf(ask);
    /** The person's own words under a quote of it; one row has one answer, so of any of its questions. */
    const replies = row.flatMap((each) => quoted?.get(each.item) ?? []);
    const reply = replies.length
      ? own.replied(plain(redactProse(replies.map((each) => each.words).join(" ")), letters))
      : null;
    const isAnswered = replies.length === row.length && replies.every((each) => each.isAnswer);
    /** An older recommendation counts only while the newest words have none. */
    const olderOf = (each: OpenAsk) => (advice || !each.recommend ? null : adviceOf(each)!);
    const asked = wordings.get(ask) ?? "";
    const also = own.alsoAsked(
      others
        .map((each) => {
          const older = olderOf(each);
          return `“${wordings.get(each)}”${older ? ` (${words.recommend(older)})` : ""}`;
        })
        .join(", "),
    );
    const note = [
      reply,
      !isAnswered && advice,
      piece && words.blocks(plain(pieceWords(piece), letters)),
      via === "text" && own.guess,
      others.length > 0 && (advice ? also : sentence(also)),
    ].filter(Boolean);
    const quote = [
      asked,
      ...(advice ? [words.recommend(advice)] : []),
      ...others.flatMap((each) => {
        const older = olderOf(each);
        return [wordings.get(each), ...(older ? [words.recommend(older)] : [])];
      }),
      // For the agent, in the order of the questions.
      ...(others.length ? [row.map((each) => `[${shortId(each)}]`).join(" ")] : []),
    ];
    // As a sent reply: no button, until the turn that reads it is over.
    if (isAnswered) return { id: item, sign: "work", text: asked, note: note.join(" · ") };
    return {
      id: item,
      sign: "open",
      text: asked,
      ...(note.length ? { note: note.join(" · ") } : {}),
      // What the person does themselves needs no yes.
      ...(ask.due !== undefined && others.length === 0 ? writesFor(item, context) : {}),
      ...(advice && (ask.due === undefined || others.length > 0)
        ? {
            acts: [
              {
                label: own.agree,
                // The host puts the words of the first one above it.
                say: agreeSay(row, advice, wordings, own),
                card: own.agreed,
                main: true,
              },
            ],
          }
        : {}),
      quote: quote.join("\n"),
    };
  });
};

const nowItems = (context: Context): PanelItem[] => {
  const { state, words, own, links, letters } = context;
  const running = piecesOf(state.running).map((item): PanelItem => {
    const { what, time } = runningWords(item, state.now, words, letters);
    return {
      id: item.ref,
      sign: "run",
      text: what,
      meta: time,
      ...(item.helper ? { chat: item.helper } : {}),
      ...prLink(links.branch(item.branch), context),
    };
  });
  const trouble = state.trouble.map((item): PanelItem => ({
    id: item.id,
    sign: "bad",
    text: plain(item.title, letters),
    note: sentence(troubleWords(item, state.now, words)),
    ...prLink(item.pr ?? links.branch(item.branch), context),
  }));
  const next = state.next
    ? [
        {
          id: state.next.id,
          sign: "open" as const,
          text: own.next(plain(state.next.text, letters)),
        },
      ]
    : state.ready.map(({ pr, title }): PanelItem => ({
        id: `pr-${pr}`,
        sign: "open",
        text: plain(title, letters),
        meta: own.ready,
        ...prLink(pr, context),
      }));
  return [...running, ...trouble, ...next];
};

const releaseItem = ({ tag }: { tag: string }, { links, own }: Context): PanelItem => {
  const version = versionOf(tag);
  return {
    id: `tag-${tag}`,
    sign: "done",
    text: own.out(version),
    ...releaseLink(tag, links.release(tag), null, own),
  };
};

const mergeItem = (each: CatchUp["done"]["merged"][number], context: Context): PanelItem => {
  const { own, links, letters } = context;
  const release = links.releaseOf(each.sha);
  return {
    id: `pr-${each.pr}`,
    sign: "done",
    text: sentence(plain(readTitle(each).text, letters)),
    ...(release ? releaseLink(release.tag, release.url, each.pr, own) : prLink(each.pr, context)),
  };
};

const noteItem = (note: KeptNote, { words, own, letters }: Context): PanelItem => {
  const drop = own.dropIt(`workit catch-up --done ${shortId(note)}`);
  return {
    id: note.item,
    sign: "open",
    text: plain(note.text, letters),
    note: own.noted(words.notes[note.kind]),
    acts: [
      ...(note.kind === "rule" ? [{ label: own.keep, say: own.keepIt }] : []),
      { label: own.drop, say: drop, undo: true },
    ],
  };
};

/** The other notes of a tidy-up are no news: one row at the end, closed, not counted. */
const notesRow = (context: Context, max: number): PanelItem[] => {
  const notes = context.state.noted.filter(({ isNew, kind }) => isNew && kind !== "rule");
  return notes.length
    ? [
        {
          id: "notes",
          sign: "open",
          text: context.own.notes(notes.length),
          quiet: true,
          inside: notes.slice(0, max).map((note) => noteItem(note, context)),
        },
      ]
    : [];
};

const newsItems = (context: Context): PanelItem[] => {
  const { state, words, own, letters } = context;
  const { merged, released, decided, rules } = newsOf(state);
  return [
    ...released.map((each) => releaseItem(each, context)),
    ...merged.toReversed().map((each) => mergeItem(each, context)),
    ...decided.map(({ id, text, undo }): PanelItem => {
      const chosen = plain(text, letters);
      return {
        id,
        sign: "done",
        text: chosen,
        note: words.decided,
        // The command as it was written: a cut one would do something else.
        acts: [{ label: own.undo, say: own.undoIt(undo), undo: true }],
        quote: `${chosen}\n${words.undo(undo)}`,
      };
    }),
    ...rules.map((note) => noteItem(note, context)),
  ];
};

/** What was done before the person was last here, newest first: no news, so not counted. */
const doneBefore = (context: Context): PanelItem[] => {
  const { done } = context.state;
  const { merged, released } = newsOf(context.state);
  return [
    ...done.released
      .filter((each) => !released.includes(each))
      .toReversed()
      .map((each) => releaseItem(each, context)),
    ...done.merged
      .filter((each) => !merged.includes(each))
      .toReversed()
      .map((each) => mergeItem(each, context)),
  ];
};

/** At most `max` items, the last of them the count of what is left out. */
const upTo = (items: readonly PanelItem[], max: number, words: Words, id = "rest"): PanelItem[] =>
  items.length > max
    ? [
        ...items.slice(0, max - 1),
        {
          id,
          sign: items[max - 1].sign === "done" ? "done" : "open",
          text: words.more(items.length - max + 1),
          quiet: true,
        },
      ]
    : [...items];

/** With nothing under it the tab's own words are enough: a row says it only above another. */
const orNothing = (
  items: readonly PanelItem[],
  after: readonly PanelItem[],
  text: string,
): PanelItem[] =>
  items.length === 0 && after.length > 0
    ? [{ id: "nothing", sign: "done", text, quiet: true }]
    : [];

/** What a session's small bar was sent last: all there was, and the texts in it; by tab and item. */
export type BarMemory = { seen: ReadonlySet<string> | null; bar: ReadonlySet<string> };

/**
 * The first `max`, and in any case what is new since the last send. That one stays while it
 * is there: a text that left and came again would be told as new.
 */
const forBar = (
  tab: string,
  items: readonly PanelItem[],
  max: number,
  last?: BarMemory,
): PanelItem[] => {
  const keyOf = ({ id }: PanelItem) => `${tab}:${id}`;
  const stays = (item: PanelItem): boolean =>
    last?.bar.has(keyOf(item)) === true || last?.seen?.has(keyOf(item)) === false;
  const chosen = new Set(items.filter(stays));
  for (const item of items) if (chosen.size < max) chosen.add(item);
  return items.filter((item) => chosen.has(item));
};

const rolled = (items: readonly PanelItem[]): PanelTab["roll"] =>
  items.map(({ id, sign, text, note, meta }) => {
    const more = [meta && `, ${meta}`, sign === "bad" && note && `. ${note}`];
    return { item: id, text: plain([text, ...more].filter(Boolean).join(""), ROLL_LETTERS) };
  });

const requestsTab = (
  requests: readonly PersonRequest[],
  max: number,
  hosts: readonly string[],
  { words, own, letters }: Context,
): PanelTab => {
  const linkOf = ({ link }: PersonRequest) =>
    hosts.some((host) => link?.url.startsWith(host)) ? link : undefined;
  const isOver = ({ state }: PersonRequest): boolean => SIGNS[state] === "done";
  const open = requests.filter((each) => !isOver(each));
  const sorted = [...open, ...requests.filter(isOver)];
  const items = sorted.map((each): PanelItem => ({
    id: each.id,
    sign: SIGNS[each.state],
    text: plain(redactProse(each.words), letters),
    ...(each.note ? { note: plain(redactProse(each.note), letters) } : {}),
    ...(isOver(each) ? { struck: true } : {}),
    // Of what is over the link says it all.
    ...(isOver(each) && linkOf(each) ? {} : { meta: own.state[each.state] }),
    ...(linkOf(each) ? { link: linkOf(each) } : {}),
    ...(each.acts?.length ? { acts: each.acts } : {}),
  }));
  const shown = upTo(items, max, words);
  const first = open.length + OVER_AT_FIRST;
  const counts = (["work", "review", "planned", "asked"] as const).flatMap((state) => {
    const count = open.filter((each) => each.state === state).length;
    return count ? [`${count} ${own.state[state].toLowerCase()}`] : [];
  });
  return {
    id: "requests",
    name: own.requests,
    count: requests.length ? `${requests.length - open.length}/${requests.length}` : "",
    none: own.none.requests,
    items: shown,
    ...(shown.length > first ? { first, more: own.more(shown.length - first) } : {}),
    roll: counts.length ? [{ text: counts.join(", ") }] : [],
  };
};

/** The issue tracker of this checkout, as the person configured it; null for none. */
const trackerOf = (cwd: string): string | null => {
  const url = youTrackTarget(cwd);
  return url && URL.canParse(url) && /^https?:$/u.test(new URL(url).protocol)
    ? `${new URL(url).origin}/`
    : null;
};

/** The message with which the person is back, and its row, are no further apart than this. */
const SAME_MS = 5000;

/** That they are just back, until they type again; while they are away, since when. Else nothing. */
const awayWords = (
  { away, typedAt, now }: CatchUp,
  words: Words,
  own: TabWords,
  gone: Options["gone"],
): string => {
  if (gone) {
    const midnight = (at: string): number => new Date(at).setHours(0, 0, 0, 0);
    const when = (at: string): string => {
      const days = Math.round((midnight(at) - midnight(now)) / 86_400_000);
      return own.when(clockOf(at), days, dayOf(at));
    };
    const until = gone.until && Date.parse(gone.until) > Date.parse(now) ? when(gone.until) : null;
    return own.left(when(gone.since), until);
  }
  if (!away || Date.parse(typedAt ?? away.to) - Date.parse(away.to) > SAME_MS) return "";
  return own.back(timeOf(Date.parse(away.to) - Date.parse(away.from), words));
};

type Options = {
  locale: string;
  /** Left out: there is no list of them, and no tab. */
  requests?: readonly PersonRequest[];
  /** The session whose panel it is. */
  here?: string;
  /** The person said that they are away: since when, and until when. */
  gone?: { since: string; until: string | null } | null;
  /** Of this session's last send; what is sent now is written into it. */
  memory?: BarMemory;
  /** What the person quoted in the turn that goes on, by item. */
  quoted?: ReadonlyMap<string, QuotedWords>;
};

/** The catch-up in tabs; null when it cannot be made small enough. */
export const personTabs = (
  cwd: string,
  state: CatchUp,
  { locale, requests, here, gone, memory, quoted }: Options,
): PersonTabs | null => {
  const words = wordsFor(locale);
  const own = WORDS[locale.toLowerCase().split(/[-_]/u)[0]] ?? EN;
  const links = readLinks(cwd, state);
  const hosts = [...new Set([links.forge, requests && trackerOf(cwd)])].filter(
    (host) => typeof host === "string",
  );
  // What was done before gives way first: a question is never cut for it.
  const rooms = ROOMS.flatMap(([max, letters]) =>
    [max, DONE_AT_FIRST].map((old) => [max, letters, Math.min(max, old)] as const),
  );
  for (const [max, letters, old] of rooms) {
    const context: Context = { state, words, own, links, letters, locale, here, quoted };
    const needs = needsItems(context);
    /** An answered one is not counted and does not roll. */
    const waiting = needs.filter(({ sign }) => sign === "open");
    const now = nowItems(context);
    const news = newsItems(context);
    const tab = (
      id: "needs" | "now" | "news",
      name: string,
      all: readonly PanelItem[],
      items: PanelItem[] = upTo(all, max, words),
    ): PanelTab => ({
      id,
      name,
      count: String(all.length || ""),
      none: own.none[id],
      items,
      roll: rolled(forBar(id, all, MAX_ROLL[id], memory)),
    });
    // No command and no id in what the person reads here: those are for the agent.
    const others = elsewhereLine(state, words);
    const beside: PanelItem[] = [
      // Nobody knows whether these are answered, only that the agent did not ask again.
      ...earlierRow(context, max),
      ...(others
        ? [{ id: "elsewhere", sign: "open" as const, text: others, quiet: true as const }]
        : []),
    ];
    const before = doneBefore(context);
    const newsRows = [
      ...orNothing(news, before, own.nothingNew),
      ...upTo(news, max, words),
      ...upTo(before, old, words, "rest-before"),
    ];
    const first = Math.min(max, news.length) || DONE_AT_FIRST + 1;
    const notes = notesRow(context, max);
    const nothingBut =
      news.length + before.length === 0 ? orNothing([], notes, own.nothingNew) : [];
    const newsTab = tab("news", words.news, news, [...nothingBut, ...newsRows, ...notes]);
    const data: PersonTabs = {
      title: headLine(state, words) ?? own.stand,
      away: awayWords(state, words, own, gone),
      hosts,
      names: {
        main: [own.agree, own.still, own.done, own.keep],
        last: [own.done, own.later, own.undo, own.drop],
      },
      tabs: [
        tab("needs", words.labels.needs, waiting, [
          ...orNothing(needs, beside, own.none.needs),
          ...upTo(needs, max, words),
          ...beside,
        ]),
        ...(requests ? [requestsTab(requests, max, hosts, context)] : []),
        tab("now", own.now, now),
        newsRows.length > first
          ? { ...newsTab, first, more: own.more(newsRows.length - first) }
          : newsTab,
      ],
    };
    if (Buffer.byteLength(JSON.stringify(data)) > MAX_PANEL_BYTES) continue;
    if (memory) {
      const all = { needs: waiting, now, news };
      memory.seen = new Set(
        Object.entries(all).flatMap(([id, items]) => items.map((item) => `${id}:${item.id}`)),
      );
      memory.bar = new Set(
        data.tabs.flatMap(({ id, roll }) =>
          roll.flatMap(({ item }) => item ?? []).map((item) => `${id}:${item}`),
        ),
      );
    }
    return data;
  }
  return null;
};
