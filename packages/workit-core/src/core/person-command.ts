// Commands Workit prints for a person to paste (#1321). Their terminal may
// stand anywhere, so a command that depends on a checkout names it, one with
// several steps stops at the first error, and none carries a trailing
// `# note`: an interactive zsh passes it to the command as arguments.
import path from "node:path";

/** Safe characters only, and no leading `=`: zsh expands `=ls` to the path of `ls`. */
const plain = (text: string): boolean => /^(?!=)[\w@%+=:,./-]+$/u.test(text);

/** `text` as one POSIX shell word: bare when it is plain, else single-quoted. */
export const shellQuote = (text: string): string =>
  plain(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/** `argv` as one line a person can paste into a POSIX shell. */
export const shellLine = (argv: readonly string[]): string => argv.map(shellQuote).join(" ");

/** A step of a line for a person: its words, or literal text no shell reads differently. */
type Step = string | readonly string[];

/**
 * `text` as one word on Windows, the same for PowerShell and Git Bash unless
 * it holds an apostrophe. PowerShell reads a bare `a,b` as a list.
 */
const windowsQuote = (text: string): string =>
  /^(?![=@])[\w@%+=:./-]+$/u.test(text) ? text : `'${text.replaceAll("'", "''")}'`;

/**
 * `commands` as one line that stops at the first error. On Windows a line two
 * shells would read differently names its shell: PowerShell for several steps
 * (its version 5 has no `&&`) and for a word with an apostrophe; Git Bash for
 * a word with a double quote, which PowerShell 5 drops from an argument.
 */
export const personSteps = (
  commands: readonly Step[],
  platform: NodeJS.Platform = process.platform,
): string => {
  const written = (quote: (word: string) => string) =>
    commands.map((step) => (typeof step === "string" ? step : step.map(quote).join(" ")));
  const holds = (char: string) =>
    commands.some((step) => typeof step !== "string" && step.some((word) => word.includes(char)));
  if (platform !== "win32") return written(shellQuote).join(" && ");
  if (holds('"')) return posixLine(written(shellQuote).join(" && "), platform);
  const [last = "", ...before] = written(windowsQuote).toReversed();
  if (!before.length && !holds("'")) return last;
  return `in PowerShell: ${before.reduce((rest, step) => `${step}; if ($?) { ${rest} }`, last)}`;
};

/**
 * Before a command that only the user's yes lets through: the agent runs it
 * when the user wants it, and a window asks them (the CLI's person-window.ts).
 */
export const WINDOW_STEP =
  "run this and a window asks them (where none opens, they run it in their own terminal)";

/** `words` as one command for a person to paste. */
export const personLine = (words: readonly string[], platform?: NodeJS.Platform): string =>
  personSteps([words], platform);

/** `commands` run in the directory `dir`, from any other. */
export const personStepsIn = (
  dir: string,
  commands: readonly Step[],
  platform?: NodeJS.Platform,
): string => personSteps([["cd", path.resolve(dir)], ...commands], platform);

/** The words of a Workit call that acts on the checkout `cwd`, from any directory. */
export const workitWords = (cwd: string, verb: string, rest: readonly string[] = []): string[] => [
  "workit",
  ...verb.split(" "),
  "--cwd",
  path.resolve(cwd),
  ...rest,
];

/** That call as one command for a person to paste. */
export const workitAt = (
  cwd: string,
  verb: string,
  rest: readonly string[] = [],
  platform?: NodeJS.Platform,
): string => personLine(workitWords(cwd, verb, rest), platform);

/** A line of POSIX tools (`cp -R`, `ln`, `&&`): on Windows it names the shell that reads it. */
export const posixLine = (command: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? `in Git Bash: ${command}` : command;
