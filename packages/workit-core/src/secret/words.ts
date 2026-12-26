// What the person reads on the field, in their language, for the window, the
// terminal and the page (docs/specs/secret-field.md#what-the-person-sees). The
// name, the reason and the command are the agent's own and stay as they are.
import { homedir } from "node:os";
import { sep } from "node:path";
import type { SecretQuestion } from "./questions";

/** From here on the command may not fit its box. */
const MANY_LINES = 8;

type Phrases = {
  agent: (session: string) => string;
  helper: (session: string) => string;
  host: (host: string, folder: string) => string;
  terminal: (folder: string) => string;
  only: string;
  scroll: (lines: number) => string;
  stdin: (folder: string) => string;
  env: (folder: string, name: string) => string;
  placeholder: string;
  promise: string;
  decline: string;
  run: string;
  /** What the page says at its end: a heading and a line. */
  ends: Record<"sent" | "declined" | "late" | "over", readonly [string, string]>;
};

const EN: Phrases = {
  agent: (session) => `The agent of "${session}" asks`,
  helper: (session) => `A helper of "${session}" asks`,
  host: (host, folder) => `${host} asks, in ${folder}`,
  terminal: (folder) => `Asked from a terminal, in ${folder}`,
  only: "Only this command gets it, once",
  scroll: (lines) => `${lines} lines, scroll to read all`,
  stdin: (folder) => `In ${folder}, on standard input`,
  env: (folder, name) => `In ${folder}, in the variable ${name}`,
  placeholder: "Type it here",
  promise: "Workit shows it neither to the agent nor in the chat, and keeps it in no log.",
  decline: "Decline",
  run: "Run it",
  ends: {
    sent: ["The command has it", "You can close this page."],
    declined: ["Declined", "The command does not run. You can close this page."],
    late: ["Too late", "The time is over, and the command did not run."],
    over: [
      "This question was opened before, or is over",
      "Was it not you who opened it? Then do not type anything: without you the command does not run.",
    ],
  },
};

const ES: Phrases = {
  agent: (session) => `Lo pide el agente de «${session}»`,
  helper: (session) => `Lo pide un ayudante de «${session}»`,
  host: (host, folder) => `Lo pide ${host}, en ${folder}`,
  terminal: (folder) => `Se pide desde una terminal, en ${folder}`,
  only: "Solo lo recibe este comando, una vez",
  scroll: (lines) => `${lines} líneas, desplázate para leerlas todas`,
  stdin: (folder) => `En ${folder}, por la entrada estándar`,
  env: (folder, name) => `En ${folder}, en la variable ${name}`,
  placeholder: "Escríbelo aquí",
  promise: "Workit no se lo muestra al agente ni lo deja en el chat o en los registros.",
  decline: "Rechazar",
  run: "Ejecutar",
  ends: {
    sent: ["Listo, ya lo tiene el comando", "Puedes cerrar esta página."],
    declined: ["Rechazado", "El comando no se ejecuta. Puedes cerrar esta página."],
    late: ["Se acabó el tiempo", "El comando no se ejecutó."],
    over: [
      "Esta pregunta ya se abrió antes o ya terminó",
      "¿No la abriste tú? Entonces no escribas nada: sin ti, el comando no se ejecuta.",
    ],
  },
};

const PT: Phrases = {
  agent: (session) => `Quem pede é o agente de “${session}”`,
  helper: (session) => `Quem pede é um ajudante de “${session}”`,
  host: (host, folder) => `Quem pede é o ${host}, em ${folder}`,
  terminal: (folder) => `Pedido de um terminal, em ${folder}`,
  only: "Só este comando recebe, uma única vez",
  scroll: (lines) => `${lines} linhas, role para ler tudo`,
  stdin: (folder) => `Em ${folder}, pela entrada padrão`,
  env: (folder, name) => `Em ${folder}, na variável ${name}`,
  placeholder: "Digite aqui",
  promise: "O Workit não mostra isso ao agente nem deixa no chat ou nos registros.",
  decline: "Recusar",
  run: "Executar",
  ends: {
    sent: ["Pronto, o comando já recebeu", "Você pode fechar esta página."],
    declined: ["Recusado", "O comando não será executado. Você pode fechar esta página."],
    late: ["O tempo acabou", "O comando não foi executado."],
    over: [
      "Esta pergunta já foi aberta antes ou já terminou",
      "Não foi você quem abriu? Então não digite nada: sem você, o comando não é executado.",
    ],
  },
};

const PHRASES: Readonly<Record<string, Phrases>> = { en: EN, es: ES, pt: PT };
export const languageOf = (locale: string): string => {
  const language = locale.toLowerCase().split(/[-_]/u)[0];
  return Object.hasOwn(PHRASES, language) ? language : "en";
};

const askerOf = ({ asker }: SecretQuestion, words: Phrases): string =>
  asker.kind === "host"
    ? asker.name
      ? words.host(asker.name, asker.folder)
      : words.terminal(asker.folder)
    : words[asker.kind](asker.session.replace(/\s+/gu, " ").trim().slice(0, 60));

export const secretWords = (question: SecretQuestion, locale: string) => {
  const language = languageOf(locale);
  const words = PHRASES[language];
  const { name, why, command, cwd, env } = question;
  const home = homedir();
  const folder =
    cwd === home || cwd.startsWith(`${home}${sep}`) ? `~${cwd.slice(home.length)}` : cwd;
  const lines = command.split("\n");
  const { only, placeholder, promise, decline, run, ends } = words;
  return {
    language,
    name,
    asker: askerOf(question, words),
    why,
    only: `${only}${lines.length > MANY_LINES ? ` (${words.scroll(lines.length)})` : ""}:`,
    command: lines,
    place: env ? words.env(folder, env) : words.stdin(folder),
    placeholder,
    promise,
    decline,
    run,
    ends,
  };
};
export type SecretWords = ReturnType<typeof secretWords>;
export const secretEnds = (locale: string): Phrases["ends"] => PHRASES[languageOf(locale)].ends;
