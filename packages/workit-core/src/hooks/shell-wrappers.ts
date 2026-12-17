// The one table of command wrappers the hooks read past (`sudo`, `env -i`,
// `timeout 30`, `flock -w 5 lock`, `nice -n 5`, `npx`); raw-git.ts and
// write-gate.ts read their subsets from it. Pure string handling, no I/O.

import { ShellAnalysisError } from "./shell-words";

/** How a wrapper reads its words: the options that take a value, and how many operands come before the command. */
export type Wrapper = { values: readonly string[]; operands?: number };

export const WRAPPERS: Readonly<Record<string, Wrapper>> = {
  sudo: {
    values: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-r", "-t", "-U"].concat([
      "--user",
      "--group",
      "--host",
      "--prompt",
      "--chdir",
    ]),
  },
  doas: { values: ["-u", "-C"] },
  command: { values: [] },
  builtin: { values: [] },
  env: { values: ["-u", "-C", "--unset", "--chdir"] },
  nohup: { values: [] },
  setsid: { values: [] },
  time: { values: ["-f", "-o", "--format", "--output"] },
  exec: { values: ["-a"] },
  nice: { values: ["-n", "--adjustment"] },
  ionice: { values: ["-c", "-n", "-p", "--class", "--classdata"] },
  stdbuf: { values: ["-i", "-o", "-e", "--input", "--output", "--error"] },
  chronic: { values: [] },
  unbuffer: { values: [] },
  wsl: { values: ["-d", "-u", "--cd", "--distribution", "--user"] },
  timeout: { values: ["-s", "-k", "--signal", "--kill-after"], operands: 1 },
  flock: { values: ["-w", "-E", "--timeout", "--conflict-exit-code"], operands: 1 },
  chrt: { values: ["-T", "-P", "-D"], operands: 1 },
  coproc: { values: [] },
  taskset: { values: [], operands: 1 },
  watch: { values: ["-n", "-d", "--interval", "--differences", "-q", "--equexit"] },
  npx: { values: ["-p", "--package"] },
  bunx: { values: ["-p", "--package"] },
  busybox: { values: [] },
  "!": { values: [] },
  "&": { values: [] },
};

/** Nested scripts (`bash -c`, `eval`, `flock … -c`) are followed this deep: the deepest cap any guard used. */
export const MAX_SCRIPT_DEPTH = 4;

/**
 * A script nested past MAX_SCRIPT_DEPTH: every guard stops reading there, so
 * the command is unanalyzable and denied, never judged on what was read.
 */
export class ScriptDepthError extends ShellAnalysisError {
  constructor() {
    super("commands nest too deep");
  }
}

/** Words that open or continue a compound command: the command follows them. */
const LEADS = new Set(["if", "then", "else", "elif", "while", "until", "do", "{"]);

const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/;

/** A word as a command name: its last path part, lower case, without `.exe`. */
export const wrapperName = (word: string | undefined): string =>
  (word?.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");

export type Unwrapped = {
  /** Index into the input of the command the wrappers run (the input's length when none). */
  at: number;
  /** Assignments before the command and after `env`/`sudo` (`A=1 env -i B=2 cmd`). */
  env: Record<string, string>;
  /** The wrappers read past, outermost first. */
  wrappers: string[];
  /** `env -C dir`, `sudo -D dir`, `wsl --cd dir`: where the command runs. */
  chdir?: string;
  /** `env -S '<line>'`: the command line env splits and runs instead. */
  split?: string;
};

/** Whether a wrapper option takes the next word; a short cluster does when its last option does (`sudo -iu root`). */
export const takesValue = (values: readonly string[], option: string): boolean =>
  values.includes(option) ||
  (/^-[a-zA-Z]{2,}$/.test(option) && values.includes(`-${option.at(-1)}`));

const CHDIR = /^(?:-C|-D|--chdir|--cd)$/;

/** Read past leading assignments, compound keywords and wrappers with their options and operands. */
export const unwrap = (words: readonly string[]): Unwrapped => {
  const found: Unwrapped = { at: 0, env: {}, wrappers: [] };
  for (;;) {
    const word = words[found.at];
    if (word === undefined) return found;
    const assignment = ASSIGNMENT.exec(word);
    const name = wrapperName(word);
    if (assignment) {
      found.env[assignment[1]] = assignment[2];
      found.at++;
    } else if (LEADS.has(word)) found.at++;
    else if (Object.hasOwn(WRAPPERS, name)) {
      const { values, operands = 0 } = WRAPPERS[name];
      found.wrappers.push(name);
      found.at++;
      for (
        let option = words[found.at];
        option?.startsWith("-") && option !== "--";
        option = words[found.at]
      ) {
        if (name === "env") {
          const split = /^(?:-[^-]*S|--split-string=?)(.*)$/s.exec(option);
          if (split) {
            found.split = [
              split[1] || words[found.at + 1],
              ...words.slice(found.at + (split[1] ? 1 : 2)),
            ]
              .filter((part) => part !== undefined)
              .join(" ");
            found.at = words.length;
            return found;
          }
        }
        const value = /^(--[\w-]+)=(.*)$/s.exec(option);
        if (value) {
          if (CHDIR.test(value[1])) found.chdir = value[2];
          found.at++;
        } else if (takesValue(values, option)) {
          if (CHDIR.test(option) && words[found.at + 1] !== undefined)
            found.chdir = words[found.at + 1];
          found.at += 2;
        } else found.at++;
      }
      if (words[found.at] === "--") found.at++;
      if (name === "env" || name === "sudo")
        for (
          let next = ASSIGNMENT.exec(words[found.at] ?? "");
          next;
          next = ASSIGNMENT.exec(words[found.at] ?? "")
        ) {
          found.env[next[1]] = next[2];
          found.at++;
        }
      found.at = Math.min(words.length, found.at + operands);
    } else return found;
  }
};
