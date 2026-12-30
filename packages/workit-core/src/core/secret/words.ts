// What the person reads on the field, in their language, for the window and the
// terminal (docs/specs/secret-field.md#what-the-person-sees). The name, the
// reason and the command are the agent's own and stay as they are.
import type { SecretQuestion } from "./questions";

/** From here on the command may not fit its box in the window. */
const MANY_LINES = 8;
const TITLE_LENGTH = 60;

type Phrases = {
  agent: (session: string) => string;
  helper: (session: string) => string;
  only: string;
  scroll: (lines: number) => string;
  stdin: (folder: string) => string;
  env: (folder: string, name: string) => string;
  placeholder: string;
  promise: string;
  /** The question ended while the person typed. */
  late: string;
  decline: string;
  run: string;
};

const EN: Phrases = {
  agent: (session) => `The agent of "${session}" asks`,
  helper: (session) => `A helper of "${session}" asks`,
  only: "Only this command gets it, once:",
  scroll: (lines) => `${lines} lines, scroll to read all`,
  stdin: (folder) => `In ${folder}, on standard input`,
  env: (folder, name) => `In ${folder}, in the variable ${name}`,
  placeholder: "Type it here",
  promise: "Workit shows it neither to the agent nor in the chat, and keeps it in no log.",
  late: "Too late: the command did not run, and what you typed is gone. Enter closes this.",
  decline: "Decline",
  run: "Run it",
};

const ES: Phrases = {
  agent: (session) => `Lo pide el agente de «${session}»`,
  helper: (session) => `Lo pide un ayudante de «${session}»`,
  only: "Solo lo recibe este comando, una vez:",
  scroll: (lines) => `${lines} líneas, desplázate para leerlas todas`,
  stdin: (folder) => `En ${folder}, por la entrada estándar`,
  env: (folder, name) => `En ${folder}, en la variable ${name}`,
  placeholder: "Escríbelo aquí",
  promise: "Workit no se lo muestra al agente ni lo deja en el chat o en los registros.",
  late: "Se acabó el tiempo: el comando no se ejecutó y lo que escribiste se borró. Cierra con Enter.",
  decline: "Rechazar",
  run: "Ejecutar",
};

const PT: Phrases = {
  agent: (session) => `Quem pede é o agente de “${session}”`,
  helper: (session) => `Quem pede é um ajudante de “${session}”`,
  only: "Só este comando recebe, uma única vez:",
  scroll: (lines) => `${lines} linhas, role para ler tudo`,
  stdin: (folder) => `Em ${folder}, pela entrada padrão`,
  env: (folder, name) => `Em ${folder}, na variável ${name}`,
  placeholder: "Digite aqui",
  promise: "O Workit não mostra isso ao agente nem deixa no chat ou nos registros.",
  late: "O tempo acabou: o comando não foi executado e o que você digitou foi apagado. Feche com Enter.",
  decline: "Recusar",
  run: "Executar",
};

const PHRASES = new Map([
  ["en", EN],
  ["es", ES],
  ["pt", PT],
]);

export const secretWords = (
  { name, why, asker, command, cwd, env }: SecretQuestion,
  locale: string,
) => {
  const words = PHRASES.get(locale.toLowerCase().split(/[-_]/u)[0]) ?? EN;
  const { only, placeholder, promise, late, decline, run } = words;
  const lines = command.split("\n");
  return {
    name,
    asker: words[asker.kind](asker.session.replace(/\s+/gu, " ").trim().slice(0, TITLE_LENGTH)),
    why,
    only,
    scroll: lines.length > MANY_LINES ? words.scroll(lines.length) : "",
    command: lines,
    place: env ? words.env(cwd, env) : words.stdin(cwd),
    placeholder,
    promise,
    late,
    decline,
    run,
  };
};
export type SecretWords = ReturnType<typeof secretWords>;
