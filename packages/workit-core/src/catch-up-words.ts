// The person's words of the catch-up in the configured locale. The items stay as they were written.
import { readConfig } from "./core/config";
import type { Kind } from "./catch-up-done";
import type { Trouble } from "./catch-up";

const MINUTE = 60_000;

/** "40 min", "8 h 54 min", "32 h", "3 days". */
const span = (ms: number, days: string): string => {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.round(hours / 24)} ${days}`;
  return hours >= 24 || minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
};

const en = {
  labels: {
    needs: "Needs you",
    done: "Done",
    running: "Running",
    trouble: "Trouble",
    next: "Next",
    noted: "Noted",
  },
  /** What came since the person left, on every surface with the same count (`newsOf`). */
  news: "What’s new",
  notLanded: "Not landed",
  decided: "Decided for you",
  undo: (command: string) => `undo: ${command}`,
  blocks: (piece: string) => `blocks ${piece}`,
  due: (day: string) => `yours, due ${day}`,
  notes: {
    decision: "decision",
    dropped: "dropped",
    lesson: "lesson",
    rule: "rule",
    wish: "wish",
    question: "question",
  },
  noted: (all: number, fresh: number) =>
    `${all} at a compaction, not confirmed by you, ${fresh} new: workit catch-up --noted`,
  days: "days",
  away: (time: string) => `You were away ${time}.`,
  /** The label of the absence where a question stands first, and what came in it, in the middle of a sentence. */
  awayRow: "Away",
  fresh: (count: number) => (count === 1 ? "1 thing is new" : `${count} things are new`),
  /** The card: in OpenCode Desktop for a screen reader and as tips, in T3 Code from `send` on also as text. */
  card: {
    name: "Catch-up",
    close: "Dismiss",
    quote: "Quote",
    comment: "Add an optional comment...",
    add: "Add comment",
    send: "Send",
    sent: "Sent",
    notSent: "Not sent:",
    notKeptStopped: "Not saved: the agent has stopped. Send it, or keep this thread open.",
    notKept: "Not saved. Send it, or keep this thread open.",
    notRead: "Comments saved here show again once the agent has run.",
    over: "Settled since then",
    loading: "Loading...",
    gone: "Nothing to show any more.",
  },
  failedToShow: (command: string) => `The catch-up could not be shown: ${command} shows it.`,
  awayOn: (time: string) =>
    `Workit: away is on since ${time}, questions wait. Back? Say so, or run: workit away --end`,
  worked: "The agent worked the whole time.",
  shortly: "The agent worked for short times.",
  working: (time: string) => `The agent worked ${time} of it and is still at work.`,
  stopped: (when: string) => `The agent stopped ${when}.`,
  stoppedForYou: (when: string) => `The agent stopped ${when} and waits for you.`,
  idle: "The agent did nothing meanwhile.",
  at: (days: number, time: string) =>
    days === 0 ? `at ${time}` : days === 1 ? `yesterday at ${time}` : `${days} days ago`,
  since: (days: number) =>
    days === 0 ? "today" : days === 1 ? "since yesterday" : `in ${days} days`,
  sinceClock: (time: string) => `since ${time}`,
  nothing: "nothing",
  nothingNew: "nothing new",
  recommend: (text: string) => `I recommend: ${text}`,
  /** What an agent's `Settled:` line closed; `hidden` adds how to see it, where a command can be typed. */
  unseen: (settled: number) => `${settled} settled by the agent`,
  hidden: (unseen: string) => `${unseen}: workit catch-up --noted`,
  more: (count: number) => `${count} more`,
  /** What a newer list no longer has, and nobody settled. */
  leftOut: (count: number) => `Left out of the newest list (${count})`,
  /** `also`: something waits here too. */
  elsewhere: (count: number, sessions: number, names: string, also: boolean) =>
    `${count}${also ? " more" : ""} ${count === 1 ? "waits" : "wait"} in ${sessions === 1 ? "another session" : `${sessions} other sessions`}: ${names}`,
  allNew: "all new (+)",
  someNew: (count: number) => `${count} new (+)`,
  released: (tags: string) => `${tags} released`,
  merged: (count: number) => `${count} merged`,
  earlier: "earlier",
  noMerge: (commits: number) =>
    `nothing merged yet, ${commits} ${commits === 1 ? "commit" : "commits"}`,
  kinds: {
    fixes: ["fix", "fixes"],
    new: ["new", "new"],
    inside: ["inside", "inside"],
    undone: ["undone", "undone"],
    other: ["other", "other"],
  } satisfies Record<Kind, [string, string]>,
  areas: {} as Record<string, string>,
  tests: "tests",
  build: "build",
  checks: "code checks",
  command: (name: string) => `${name} (in the background)`,
  failed: {
    check: (what: string) => `${what} failed`,
    review: "the review found a problem",
    ci: "the checks on the server failed",
    helper: (why: string) =>
      `the helper stopped with an error${why ? `: ${why}` : ", no reason given"}`,
  } satisfies Record<Trouble["kind"], unknown>,
  failingFor: (time: string) => `for ${time}`,
  inHand: "being worked on",
  untouched: "nothing is running on it",
  ready: (piece: string, pr: number) => `ready to merge: ${piece} (#${pr})`,
};

export type Words = typeof en;

const es: Words = {
  labels: {
    needs: "Te espera",
    done: "Hecho",
    running: "En curso",
    trouble: "Problemas",
    next: "Sigue",
    noted: "Anotado",
  },
  news: "Novedades",
  notLanded: "Sin integrar",
  decided: "Resuelto en tu ausencia",
  undo: (command) => `deshacer: ${command}`,
  blocks: (piece) => `frena ${piece}`,
  due: (day) => `lo haces tú, para el ${day}`,
  notes: {
    decision: "decisión",
    dropped: "descartado",
    lesson: "lección",
    rule: "regla",
    wish: "deseo",
    question: "pregunta",
  },
  noted: (all, fresh) =>
    `${all} al compactar, sin confirmar por ti, ${fresh} de ahora: workit catch-up --noted`,
  days: "días",
  away: (time) => `Estuviste fuera ${time}.`,
  awayRow: "Fuera",
  card: {
    name: "Resumen",
    close: "Cerrar",
    quote: "Citar",
    comment: "Añade un comentario opcional...",
    add: "Añadir comentario",
    send: "Enviar",
    sent: "Enviado",
    notSent: "No se envió:",
    notKeptStopped: "No se guardó: el agente se detuvo. Envíalo o deja este hilo abierto.",
    notKept: "No se guardó. Envíalo o deja este hilo abierto.",
    notRead: "Los comentarios guardados aquí vuelven a aparecer cuando el agente trabaje de nuevo.",
    over: "Ya está resuelto",
    loading: "Cargando...",
    gone: "Ya no hay nada que mostrar.",
  },
  failedToShow: (command) => `No se pudo mostrar el resumen: ${command} lo muestra.`,
  fresh: (count) => `hay ${count} ${count === 1 ? "novedad" : "novedades"}`,
  awayOn: (time) =>
    `Workit: ausente desde las ${time}, las preguntas esperan. ¿De vuelta? Dilo o ejecuta: workit away --end`,
  worked: "El agente trabajó todo el tiempo.",
  shortly: "El agente trabajó por ratos.",
  working: (time) => `El agente trabajó ${time} de ese tiempo y sigue en eso.`,
  stopped: (when) => `El agente se detuvo ${when}.`,
  stoppedForYou: (when) => `El agente se detuvo ${when} y te espera.`,
  idle: "El agente no hizo nada mientras tanto.",
  at: (days, time) =>
    days === 0 ? `a las ${time}` : days === 1 ? `ayer a las ${time}` : `hace ${days} días`,
  since: (days) => (days === 0 ? "hoy" : days === 1 ? "desde ayer" : `en ${days} días`),
  sinceClock: (time) => `desde las ${time}`,
  nothing: "nada",
  nothingNew: "nada nuevo",
  recommend: (text) => `Recomiendo: ${text}`,
  unseen: (settled) => `${settled} ${settled === 1 ? "cerrada" : "cerradas"} por el agente`,
  hidden: (unseen) => `${unseen}: workit catch-up --noted`,
  more: (count) => `${count} más`,
  leftOut: (count) => `Fuera de la lista más reciente (${count})`,
  elsewhere: (count, sessions, names, also) =>
    `${count === 1 ? "Espera" : "Esperan"} ${count}${also ? " más" : ""} en ${sessions === 1 ? "otra sesión" : `otras ${sessions} sesiones`}: ${names}`,
  allNew: "todo nuevo (+)",
  someNew: (count) => `${count} ${count === 1 ? "nuevo" : "nuevos"} (+)`,
  released: (tags) => `${tags} publicada`,
  merged: (count) => `${count} ${count === 1 ? "integrado" : "integrados"}`,
  earlier: "antes",
  noMerge: (commits) => `nada integrado aún, ${commits} ${commits === 1 ? "commit" : "commits"}`,
  kinds: {
    fixes: ["arreglo", "arreglos"],
    new: ["novedad", "novedades"],
    inside: ["interno", "internos"],
    undone: ["deshecho", "deshechos"],
    other: ["otro", "otros"],
  },
  areas: {
    tests: "pruebas",
    "less code": "menos código",
    docs: "documentación",
    upkeep: "mantención",
  },
  tests: "pruebas",
  build: "compilación",
  checks: "revisión del código",
  command: (name) => `${name} (en segundo plano)`,
  failed: {
    check: (what) => `falló: ${what}`,
    review: "la revisión encontró un problema",
    ci: "fallaron las comprobaciones del servidor",
    helper: (why) =>
      `el agente de apoyo se detuvo por un error${why ? `: ${why}` : ", sin motivo indicado"}`,
  },
  failingFor: (time) => `hace ${time}`,
  inHand: "ya se está viendo",
  untouched: "nada corre sobre esto",
  ready: (piece, pr) => `listo para integrar: ${piece} (#${pr})`,
};

const pt: Words = {
  labels: {
    needs: "Espera você",
    done: "Feito",
    running: "Em curso",
    trouble: "Problemas",
    next: "A seguir",
    noted: "Anotado",
  },
  news: "Novidades",
  notLanded: "Sem integrar",
  decided: "Resolvido na sua ausência",
  undo: (command) => `desfazer: ${command}`,
  blocks: (piece) => `trava ${piece}`,
  due: (day) => `você faz, até ${day}`,
  notes: {
    decision: "decisão",
    dropped: "descartado",
    lesson: "lição",
    rule: "regra",
    wish: "desejo",
    question: "pergunta",
  },
  noted: (all, fresh) =>
    `${all} ao compactar, sem sua confirmação, ${fresh} de agora: workit catch-up --noted`,
  days: "dias",
  away: (time) => `Você ficou fora ${time}.`,
  awayRow: "Fora",
  card: {
    name: "Resumo",
    close: "Fechar",
    quote: "Citar",
    comment: "Adicione um comentário opcional...",
    add: "Adicionar comentário",
    send: "Enviar",
    sent: "Enviado",
    notSent: "Não foi enviado:",
    notKeptStopped: "Não foi salvo: o agente parou. Envie ou deixe esta conversa aberta.",
    notKept: "Não foi salvo. Envie ou deixe esta conversa aberta.",
    notRead: "Os comentários salvos aqui voltam a aparecer quando o agente trabalhar de novo.",
    over: "Já foi resolvido",
    loading: "Carregando...",
    gone: "Não há mais nada para mostrar.",
  },
  failedToShow: (command) => `Não foi possível mostrar o resumo: ${command} o mostra.`,
  fresh: (count) => `há ${count} ${count === 1 ? "novidade" : "novidades"}`,
  awayOn: (time) =>
    `Workit: ausente desde ${time}, as perguntas esperam. Voltou? Diga ou execute: workit away --end`,
  worked: "O agente trabalhou o tempo todo.",
  shortly: "O agente trabalhou por alguns momentos.",
  working: (time) => `O agente trabalhou ${time} desse tempo e continua trabalhando.`,
  stopped: (when) => `O agente parou ${when}.`,
  stoppedForYou: (when) => `O agente parou ${when} e espera você.`,
  idle: "O agente não fez nada nesse tempo.",
  at: (days, time) =>
    days === 0 ? `às ${time}` : days === 1 ? `ontem às ${time}` : `há ${days} dias`,
  since: (days) => (days === 0 ? "hoje" : days === 1 ? "desde ontem" : `em ${days} dias`),
  sinceClock: (time) => `desde ${time}`,
  nothing: "nada",
  nothingNew: "nada novo",
  recommend: (text) => `Recomendo: ${text}`,
  unseen: (settled) => `${settled} ${settled === 1 ? "encerrada" : "encerradas"} pelo agente`,
  hidden: (unseen) => `${unseen}: workit catch-up --noted`,
  more: (count) => `mais ${count}`,
  leftOut: (count) => `Fora da lista mais recente (${count})`,
  elsewhere: (count, sessions, names, also) =>
    `${also ? "Mais " : ""}${count} ${count === 1 ? "espera" : "esperam"} em ${sessions === 1 ? "outra sessão" : `outras ${sessions} sessões`}: ${names}`,
  allNew: "tudo novo (+)",
  someNew: (count) => `${count} ${count === 1 ? "novo" : "novos"} (+)`,
  released: (tags) => `${tags} publicada`,
  merged: (count) => `${count} ${count === 1 ? "integrado" : "integrados"}`,
  earlier: "antes",
  noMerge: (commits) => `nada integrado ainda, ${commits} ${commits === 1 ? "commit" : "commits"}`,
  kinds: {
    fixes: ["correção", "correções"],
    new: ["novidade", "novidades"],
    inside: ["interno", "internos"],
    undone: ["desfeito", "desfeitos"],
    other: ["outro", "outros"],
  },
  areas: {
    tests: "testes",
    "less code": "menos código",
    docs: "documentação",
    upkeep: "manutenção",
  },
  tests: "testes",
  build: "compilação",
  checks: "verificação do código",
  command: (name) => `${name} (em segundo plano)`,
  failed: {
    check: (what) => `falhou: ${what}`,
    review: "a revisão encontrou um problema",
    ci: "as verificações do servidor falharam",
    helper: (why) =>
      `o agente de apoio parou por um erro${why ? `: ${why}` : ", sem motivo informado"}`,
  },
  failingFor: (time) => `há ${time}`,
  inHand: "já está sendo visto",
  untouched: "nada em curso sobre isso",
  ready: (piece, pr) => `pronto para integrar: ${piece} (#${pr})`,
};

const WORDS: Readonly<Record<string, Words>> = { en, es, pt };

/** The words of `locale` ("es-CL" reads es); English for a language without any. */
export const wordsFor = (locale: string): Words =>
  WORDS[locale.toLowerCase().split(/[-_]/u)[0]] ?? en;

/** The configured locale; English when the configuration cannot be read. */
export const configuredLocale = (): string => {
  try {
    return readConfig().locale;
  } catch {
    return "en";
  }
};

/** The local time of day: "14:05". */
export const clockOf = (at: string): string => {
  const date = new Date(at);
  return [date.getHours(), date.getMinutes()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
};

export const timeOf = (ms: number, words: Words): string => span(ms, words.days);
