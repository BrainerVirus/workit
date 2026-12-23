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

const powerShellQuote = (text: string): string => `'${text.replaceAll("'", "''")}'`;

const POWERSHELL = "in PowerShell: ";

/**
 * A Workit call that acts on the checkout `cwd`, from any directory: `verb`,
 * `--cwd`, then `rest`. On Windows a word with an apostrophe has one spelling
 * per shell, so the line is written for PowerShell and says so.
 */
export const workitAt = (
  cwd: string,
  verb: string,
  rest: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): string => {
  const words = ["--cwd", path.resolve(cwd), ...rest];
  const powerShell = platform === "win32" && words.some((word) => word.includes("'"));
  const quoted = powerShell
    ? words.map((word) => (plain(word) ? word : powerShellQuote(word))).join(" ")
    : shellLine(words);
  return `${powerShell ? POWERSHELL : ""}workit ${verb} ${quoted}`;
};

/**
 * `commands` as one line that stops at the first error. Windows PowerShell 5 has
 * no `&&`, so on Windows several steps are written for PowerShell and say so.
 */
export const personSteps = (
  commands: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string => {
  if (platform !== "win32" || commands.length < 2) return commands.join(" && ");
  const [last = "", ...before] = commands
    .map((command) => (command.startsWith(POWERSHELL) ? command.slice(POWERSHELL.length) : command))
    .toReversed();
  return `${POWERSHELL}${before.reduce((rest, step) => `${step}; if ($?) { ${rest} }`, last)}`;
};

/** `commands` run in the directory `dir`, from any other. */
export const personStepsIn = (
  dir: string,
  commands: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string => {
  const at = path.resolve(dir);
  return personSteps(
    [`cd ${platform === "win32" ? powerShellQuote(at) : shellQuote(at)}`, ...commands],
    platform,
  );
};

/** A line of POSIX tools (`cp -R`, `ln`, `&&`): on Windows it names the shell that reads it. */
export const posixLine = (command: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? `in Git Bash: ${command}` : command;
