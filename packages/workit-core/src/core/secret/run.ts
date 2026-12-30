// Runs the one approved command with the value the person typed
// (docs/specs/secret-field.md). The value goes in on stdin, or in one
// environment variable: never as an argument and never in a file. What the
// command prints is masked as a whole, after it ended, before anyone reads it.
import { spawn, spawnSync } from "node:child_process";
import { commandLines, workitCheckTail } from "../../hooks/raw-git";

const MASK = "[SECRET]";
/** A shorter value stands in any text by chance, so its mask would say what it is: no output then. */
const MASKABLE = 6;
/** The agent gets the end of a long output; less of it also gives fewer guesses at a short code. */
const OUTPUT = 8_000;
/** So many bytes at the end of the output are kept while the command runs. */
const KEPT = 256 * 1024;

export type SecretCommand = {
  command: string;
  cwd: string;
  /** The variable that carries the value; without it, stdin does. */
  env?: string;
};
type SecretRun = { exit: number | null; output: string };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** Variables that change which program runs, or what a program loads. */
const LOADERS =
  /^(?:PATH|HOME|SHELL|IFS|ENV|BASH_ENV|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|RUBYOPT|(?:LD|DYLD|GIT|WORKIT|OPENCODE)_.*)$/iu;

/** A control, invisible or odd blank character could hide a part of the command, or turn its order around. */
const UNSEEN = /[^\P{Cc}\n\t]|[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;
const NAME_LENGTH = 60;
const WHY_LENGTH = 200;
const COMMAND_LENGTH = 4_000;

/** `workit check -- …`, `run` and `lock run` keep what a command prints. */
const keepsOutput = (command: string): boolean => {
  try {
    return commandLines(command).some((words) => workitCheckTail(words) !== null);
  } catch {
    return false;
  }
};

/** Why this cannot be asked, or null. */
export const refusal = ({
  name,
  why,
  command,
  env,
}: Omit<SecretCommand, "cwd"> & { name: string; why: string }): string | null => {
  // One short line each: more of the agent's words could look like a part of the question.
  for (const [field, text, most] of [
    ["name", name, NAME_LENGTH],
    ["why", why, WHY_LENGTH],
  ] as const)
    if (!text.trim() || text.length > most || /[\n\t]/u.test(text) || UNSEEN.test(text))
      return `${field} has to be one line of 1 to ${most} plain characters`;
  if (!command.trim()) return "name the command that needs the value";
  if (keepsOutput(command))
    return "workit check, run and lock run write the output into a log before it is masked: name the command itself";
  if (UNSEEN.test(command)) return "the command has characters that the person cannot see";
  if (command.length > COMMAND_LENGTH)
    return "the command is too long to read: put it into a script, and name that";
  if (env === undefined) return null;
  if (!NAME.test(env) || LOADERS.test(env)) return `${env} cannot carry the value`;
  // The shell would put it into the arguments of a program, which every user can list.
  const expands = new RegExp(String.raw`\$(?:\{[!#]?|env:)?${env}(?![A-Za-z0-9_])|%${env}%`, "iu");
  return expands.test(command)
    ? `$${env} in the command would show the value in the process list: let the program read ${env} itself, or leave env out and read stdin`
    : null;
};

/** The forms of the value that are looked for, the longest first: as typed, and as the common encoders write it. */
const formsOf = (value: string): string[] => {
  const forms = [value, value.trim()].flatMap((text) => {
    const bytes = Buffer.from(text);
    const hex = bytes.toString("hex");
    return [
      text,
      encodeURIComponent(text),
      JSON.stringify(text).slice(1, -1),
      bytes.toString("base64").replace(/=+$/u, ""),
      bytes.toString("base64url"),
      hex,
      hex.toUpperCase(),
    ];
  });
  return [...new Set(forms)].toSorted((a, b) => b.length - a.length);
};

/** `isCut`: the start of `text` is missing, so a part of the value may stand there. */
export const mask = (text: string, value: string, isCut = false): string => {
  if (value.trim().length < MASKABLE)
    return text === "" ? "" : "[output withheld: the value is too short to mask]";
  const forms = formsOf(value);
  const whole = forms.reduce((masked, form) => masked.replaceAll(form, MASK), text);
  // Masked first and cut then: a cut through the value would leave a part of it.
  const shown = isCut ? whole.slice(forms[0].length) : whole;
  return isCut || shown.length > OUTPUT ? `[…]${shown.slice(-OUTPUT)}` : shown;
};

/** So long a command that is stopped has to end by itself, and what it left behind may hold its output open. */
const GRACE_MS = 2_000;

/** Ends the shell and all that it started; Windows has no gentle way for that. */
const endTree = (pid: number | undefined, how: "SIGTERM" | "SIGKILL"): void => {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32")
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 10_000,
      });
    else process.kill(-pid, how);
  } catch {
    // It ended by itself.
  }
};

export const runWithSecret = (
  { command, cwd, env }: SecretCommand,
  value: string,
  { signal, base = process.env }: { signal?: AbortSignal; base?: NodeJS.ProcessEnv } = {},
): Promise<SecretRun> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve({ exit: null, output: "" });
    const child = spawn(command, {
      cwd,
      shell: true,
      // A group of its own, so that a stop also ends what the shell started.
      detached: process.platform !== "win32",
      windowsHide: true,
      env: env === undefined ? base : { ...base, [env]: value },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timers: NodeJS.Timeout[] = [];
    const stop = (): void => {
      endTree(child.pid, "SIGTERM");
      timers.push(setTimeout(() => endTree(child.pid, "SIGKILL"), GRACE_MS));
    };
    signal?.addEventListener("abort", stop, { once: true });
    let kept = Buffer.alloc(0);
    let isCut = false;
    const keep = (chunk: Buffer): void => {
      kept = Buffer.concat([kept, chunk]);
      if (kept.length <= KEPT) return;
      kept = Buffer.from(kept.subarray(-KEPT));
      isCut = true;
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const end = (exit: number | null, failed = ""): void => {
      signal?.removeEventListener("abort", stop);
      for (const timer of timers) clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exit, output: mask(kept.toString("utf8") + failed, value, isCut) });
    };
    child.on("error", (error) => end(null, error.message));
    child.on("close", (code) => end(code));
    // Something in the background may hold the output open for ever; after a stop it is ended first.
    child.on("exit", (code) => {
      timers.push(setTimeout(() => end(code), signal?.aborted ? 2 * GRACE_MS : GRACE_MS));
    });
    // A command that never reads its stdin closes the pipe.
    child.stdin.on("error", () => {});
    child.stdin.end(env === undefined ? `${value}\n` : "");
  });
