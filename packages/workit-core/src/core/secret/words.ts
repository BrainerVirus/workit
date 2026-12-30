// What the person reads on the field, in their language, for the window and the
// terminal (docs/specs/secret-field.md#what-the-person-sees). The name, the
// reason and the command are the agent's own and stay as they are.
import type { SecretQuestion } from "./questions";
import { UNSEEN } from "./run";

/** The rows that the command's box has in the window, and about how many characters go into one. */
const BOX = { rows: 8, width: 60 };
const TITLE_LENGTH = 60;

type Phrases = {
  /** The first line, always the same: the name and the reason below it are the agent's words. */
  title: string;
  agent: (session: string) => string;
  helper: (session: string) => string;
  only: string;
  scroll: (rows: number) => string;
  stdin: (folder: string) => string;
  env: (folder: string, name: string) => string;
  placeholder: string;
  promise: string;
  /** What they pasted has a line break or another control character. */
  odd: string;
  /** The question ended while the person typed. */
  late: string;
  decline: string;
  run: string;
};

const EN: Phrases = {
  title: "An agent asks for a secret",
  agent: (session) => `The agent of "${session}" asks`,
  helper: (session) => `A helper of "${session}" asks`,
  only: "Only this command gets it, once:",
  scroll: (rows) => `About ${rows} lines, scroll to read all`,
  stdin: (folder) => `In ${folder}, on standard input`,
  env: (folder, name) => `In ${folder}, in the variable ${name}`,
  placeholder: "Type it here",
  promise: "Workit shows it neither to the agent nor in the chat, and keeps it in no log.",
  odd: "Not taken: it has a line break or another control character.",
  late: "Too late: the command did not run, and what you typed is gone. Enter closes this.",
  decline: "Decline",
  run: "Run it",
};

const ES: Phrases = {
  title: "Un agente pide un dato secreto",
  agent: (session) => `Lo pide el agente de «${session}»`,
  helper: (session) => `Lo pide un ayudante de «${session}»`,
  only: "Solo lo recibe este comando, una vez:",
  scroll: (rows) => `Unas ${rows} líneas, desplázate para leerlas todas`,
  stdin: (folder) => `En ${folder}, por la entrada estándar`,
  env: (folder, name) => `En ${folder}, en la variable ${name}`,
  placeholder: "Escríbelo aquí",
  promise: "Workit no se lo muestra al agente ni lo deja en el chat o en los registros.",
  odd: "No se aceptó: tiene un salto de línea u otro carácter de control.",
  late: "Se acabó el tiempo: el comando no se ejecutó y lo que escribiste se borró. Cierra con Enter.",
  decline: "Rechazar",
  run: "Ejecutar",
};

const PT: Phrases = {
  title: "Um agente pede um dado secreto",
  agent: (session) => `Quem pede é o agente de “${session}”`,
  helper: (session) => `Quem pede é um ajudante de “${session}”`,
  only: "Só este comando recebe, uma única vez:",
  scroll: (rows) => `Cerca de ${rows} linhas, role para ler tudo`,
  stdin: (folder) => `Em ${folder}, pela entrada padrão`,
  env: (folder, name) => `Em ${folder}, na variável ${name}`,
  placeholder: "Digite aqui",
  promise: "O Workit não mostra isso ao agente nem deixa no chat ou nos registros.",
  odd: "Não foi aceito: tem uma quebra de linha ou outro caractere de controle.",
  late: "O tempo acabou: o comando não foi executado e o que você digitou foi apagado. Feche com Enter.",
  decline: "Recusar",
  run: "Executar",
};

const PHRASES = new Map([
  ["en", EN],
  ["es", ES],
  ["pt", PT],
]);

/** A letter of another alphabet can look like a plain one, and some blanks are drawn as nothing. */
const visible = (command: string): string =>
  command.replace(
    /[^ -~]/gu,
    (char) => `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
  );

export const secretWords = (
  { name, why, asker, command, cwd, env }: SecretQuestion,
  locale: string,
) => {
  const words = PHRASES.get(locale.toLowerCase().split(/[-_]/u)[0]) ?? EN;
  const { title, only, placeholder, promise, odd, late, decline, run } = words;
  const shown = visible(command);
  const rows = Math.ceil(shown.length / BOX.width);
  const session = asker.session.replace(new RegExp(UNSEEN, "gu"), " ").replace(/ +/gu, " ");
  return {
    title,
    asker: words[asker.kind](session.trim().slice(0, TITLE_LENGTH)),
    name,
    why,
    only,
    scroll: rows > BOX.rows ? words.scroll(rows) : "",
    command: shown,
    place: env ? words.env(cwd, env) : words.stdin(cwd),
    placeholder,
    promise,
    odd,
    late,
    decline,
    run,
  };
};
export type SecretWords = ReturnType<typeof secretWords>;
