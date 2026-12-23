// Commands Workit prints for a person to paste (#1321). Their terminal may
// stand anywhere, so a command that depends on a checkout names it, one with
// several steps stops at the first error, and none carries a trailing
// `# note`: an interactive zsh passes it to the command as arguments.
import path from "node:path";

/** `text` as one POSIX shell word: bare when it holds only safe characters, else single-quoted. */
export const shellQuote = (text: string): string =>
  /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/** `argv` as one line a person can paste into a POSIX shell. */
export const shellLine = (argv: readonly string[]): string => argv.map(shellQuote).join(" ");

const powerShellQuote = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** A Workit call that acts on the checkout `cwd`, from any directory: `verb`, `--cwd`, then `rest` as written. */
export const workitAt = (cwd: string, verb: string, rest = ""): string =>
  `workit ${verb} --cwd ${shellQuote(path.resolve(cwd))}${rest ? ` ${rest}` : ""}`;

/**
 * `steps` as one line that stops at the first error. Windows PowerShell 5 has
 * no `&&`, so on Windows several steps are written for PowerShell and say so.
 */
export const personSteps = (
  commands: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string => {
  if (platform !== "win32" || commands.length < 2) return commands.join(" && ");
  const [last, ...before] = commands.toReversed();
  return `in PowerShell: ${before.reduce((rest, step) => `${step}; if ($?) { ${rest} }`, last)}`;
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
