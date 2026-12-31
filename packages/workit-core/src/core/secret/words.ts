// What the person reads on the field, in their language, for the window and the
// terminal (docs/specs/secret-field.md#what-the-person-sees). The name, the
// reason and the command are the agent's own and stay as they are.
import { OPEN_KEY, type SecretQuestion } from "./questions";
import { UNSEEN } from "./run";

/** The rows that the command's box has in the window, and about how many characters go into one. */
const BOX = { rows: 8, width: 60 };
const TITLE_LENGTH = 60;
const CHORD = `Ctrl+${OPEN_KEY.toUpperCase()}`;

type Phrases = {
  /** The line above the message box in the terminal, until the person opens the field. */
  invite: string;
  /** The first line, always the same. */
  title: string;
  /** The agent's words stand below these two in quotes, so they cannot pass for a line of Workit's. */
  nameLabel: string;
  whyLabel: string;
  quoted: (text: string) => string;
  agent: (session: string) => string;
  helper: (session: string) => string;
  only: string;
  scroll: (rows: number) => string;
  stdin: (folder: string) => string;
  env: (folder: string, name: string) => string;
  placeholder: string;
  promise: string;
  /** Behind the first line: another question came, which waits, or was told to come again. */
  more: string;
  /** What they pasted has a line break or another control character. */
  odd: string;
  /** The question ended under the open field. It holds the keys, so both of these say where they go. */
  late: string;
  /** The server did not take the open field, or the plugin was stopped. */
  refused: string;
  decline: string;
  run: string;
};

const EN: Phrases = {
  invite: `An agent asks for a secret. ${CHORD} opens the field.`,
  title: "An agent asks for a secret",
  nameLabel: "What to type, in the agent's words:",
  whyLabel: "Why, in the agent's words:",
  quoted: (text) => `"${text}"`,
  agent: (session) => `The agent of "${session}" asks`,
  helper: (session) => `A helper of "${session}" asks`,
  only: "Only this command gets it, once:",
  scroll: (rows) => `About ${rows} lines, scroll to read all`,
  stdin: (folder) => `In ${folder}, on standard input`,
  env: (folder, name) => `In ${folder}, in the variable ${name}`,
  placeholder: "Click here, then type it",
  promise: "Workit shows it neither to the agent nor in the chat, and keeps it in no log.",
  more: "one more question came",
  odd: "Not taken: it has a line break or another control character.",
  late: "Too late: the command did not run. What you type here is thrown away. Enter closes this.",
  refused:
    "This question is closed: the command did not run. What you type here is thrown away. Enter closes this.",
  decline: "Decline",
  run: "Run it",
};

const ES: Phrases = {
  invite: `Un agente pide un dato secreto. ${CHORD} abre el campo.`,
  title: "Un agente pide un dato secreto",
  nameLabel: "Qué escribir, en palabras del agente:",
  whyLabel: "Por qué, en palabras del agente:",
  quoted: (text) => `«${text}»`,
  agent: (session) => `Lo pide el agente de «${session}»`,
  helper: (session) => `Lo pide un ayudante de «${session}»`,
  only: "Solo lo recibe este comando, una vez:",
  scroll: (rows) => `Unas ${rows} líneas, desplázate para leerlas todas`,
  stdin: (folder) => `En ${folder}, por la entrada estándar`,
  env: (folder, name) => `En ${folder}, en la variable ${name}`,
  placeholder: "Haz clic aquí y escríbelo",
  promise: "Workit no se lo muestra al agente ni lo deja en el chat o en los registros.",
  more: "llegó otra pregunta",
  odd: "No se aceptó: tiene un salto de línea u otro carácter de control.",
  late: "Se acabó el tiempo: el comando no se ejecutó. Lo que escribas aquí se descarta. Cierra con Enter.",
  refused:
    "Esta pregunta ya se cerró: el comando no se ejecutó. Lo que escribas aquí se descarta. Cierra con Enter.",
  decline: "Rechazar",
  run: "Ejecutar",
};

const PT: Phrases = {
  invite: `Um agente pede um dado secreto. ${CHORD} abre o campo.`,
  title: "Um agente pede um dado secreto",
  nameLabel: "O que digitar, nas palavras do agente:",
  whyLabel: "Por quê, nas palavras do agente:",
  quoted: (text) => `“${text}”`,
  agent: (session) => `Quem pede é o agente de “${session}”`,
  helper: (session) => `Quem pede é um ajudante de “${session}”`,
  only: "Só este comando recebe, uma única vez:",
  scroll: (rows) => `Cerca de ${rows} linhas, role para ler tudo`,
  stdin: (folder) => `Em ${folder}, pela entrada padrão`,
  env: (folder, name) => `Em ${folder}, na variável ${name}`,
  placeholder: "Clique aqui e digite",
  promise: "O Workit não mostra isso ao agente nem deixa no chat ou nos registros.",
  more: "chegou outra pergunta",
  odd: "Não foi aceito: tem uma quebra de linha ou outro caractere de controle.",
  late: "O tempo acabou: o comando não foi executado. O que você digitar aqui é descartado. Feche com Enter.",
  refused:
    "Esta pergunta já foi encerrada: o comando não foi executado. O que você digitar aqui é descartado. Feche com Enter.",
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
  const { invite, title, nameLabel, whyLabel, only, placeholder } = words;
  const { promise, more, odd, late, refused, decline, run } = words;
  const shown = visible(command);
  const rows = Math.ceil(shown.length / BOX.width);
  const session = asker.session.replace(new RegExp(UNSEEN, "gu"), " ").replace(/ +/gu, " ");
  return {
    invite,
    title,
    asker: words[asker.kind](session.trim().slice(0, TITLE_LENGTH)),
    nameLabel,
    name: words.quoted(name),
    whyLabel,
    why: words.quoted(why),
    only,
    scroll: rows > BOX.rows ? words.scroll(rows) : "",
    command: shown,
    place: env ? words.env(cwd, env) : words.stdin(cwd),
    placeholder,
    promise,
    more,
    odd,
    late,
    refused,
    decline,
    run,
  };
};
export type SecretWords = ReturnType<typeof secretWords>;
