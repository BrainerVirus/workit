// Runs the one approved command with the value the person typed
// (docs/specs/secret-field.md). The value goes in on stdin, or in one
// environment variable: never as an argument and never in a file. What the
// command prints is masked as a whole, after it ended, before anyone reads it.
import { spawn, spawnSync } from "node:child_process";
import { commandLines, workitCheckTail } from "../../hooks/raw-git";

const MASK = "[SECRET]";
const WITHHELD = "[output withheld: it could not be searched for the value]";
/** A shorter value stands in any text by chance, so its mask would say what it is: no output then. */
const MASKABLE = 6;
/** Of a value without its start, fewer characters stand in any text by chance. */
const LEAST = 4;
/** The agent gets the end of a long output; less of it also gives fewer guesses at a short code. */
const OUTPUT = 8_000;
/**
 * A blank next to another one, and a backslash twice as much, doubles the ways to read a text. With
 * more of them than this the search takes seconds, then hours; with so many about half a second.
 */
const CROWDED = 8;
/** A character of the value takes no more than so many in one of its forms. */
const LONGEST_FORM = 20;
/** So many bytes at the end of the output are kept while the command runs. */
const KEPT = 256 * 1024;

export type SecretCommand = {
  command: string;
  cwd: string;
  /** The variable that carries the value; without it, stdin does. */
  env?: string;
};
/** Null: it could not be started, or its output could not be read. */
type SecretRun = { exit: number | null; output: string } | null;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** Variables that change which program runs, or what a program loads. */
const LOADERS =
  /^(?:PATH|HOME|SHELL|IFS|ENV|BASH_ENV|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|RUBYOPT|(?:LD|DYLD|GIT|WORKIT|OPENCODE)_.*)$/iu;

/** A control, invisible or odd blank character could hide a part of the command, or turn its order around. */
export const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;
const NAME_LENGTH = 60;
const WHY_LENGTH = 200;
const COMMAND_LENGTH = 4_000;

/** One word of a plain command: bare, or in quotes that hold no expansion. */
const WORD = String.raw`(?:[^\s'"\\;&|<>()#]|(?<=\S)#|'[^']*'|"[^"\\]*")+`;
const PLAIN = new RegExp(`^ *${WORD}(?: +${WORD})* *$`, "u");
/** Words that the shell runs itself: they change its state or its folder, or take a command as text. */
const SHELL_WORD =
  /^(?:[.!{}:-]|\[\[|alias|bg|break|builtin|case|cd|chdir|command|continue|coproc|declare|do|done|elif|else|emulate|end|esac|eval|exec|exit|export|fg|fi|for|foreach|function|hash|if|in|let|local|logout|nocorrect|noglob|popd|pushd|read|readonly|repeat|return|select|set|setopt|shift|source|then|time|trap|typeset|ulimit|umask|unalias|unset|unsetenv|unsetopt|until|wait|while)$/u;

/**
 * One program with its words, which every shell reads alike. So OpenCode's rules see what they
 * would see in its shell tool, and the person reads all that runs.
 */
const isPlain = (command: string): boolean => {
  const first = command.trim().split(" ")[0];
  if (/[$`]/u.test(command) || !PLAIN.test(command) || /['"=]/u.test(first)) return false;
  try {
    // More than one: a script in the words, as in `sh -c '…'`, or a program that starts others.
    return !SHELL_WORD.test(first) && commandLines(command).length === 1;
  } catch {
    return false;
  }
};

/** `workit check -- …`, `run` and `lock run` keep what a command prints. */
const keepsOutput = (command: string): boolean =>
  commandLines(command).some((words) => workitCheckTail(words) !== null);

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
    if (!text.trim() || text.length > most || UNSEEN.test(text))
      return `${field} has to be one line of 1 to ${most} plain characters`;
  if (!command.trim()) return "name the command that needs the value";
  if (command.length > COMMAND_LENGTH)
    return "the command is too long to read: put it into a script, and name that";
  if (UNSEEN.test(command))
    return "the command has a line break or a character that the person cannot see: put it into a script, and name that";
  if (process.platform === "win32" && /['^%]/u.test(command))
    return "on Windows the shell reads ', ^ and % in its own way: use double quotes, or put it into a script and name that";
  if (!isPlain(command))
    return "the command gets the value by itself, on stdin or in env, so name only the program that reads it. One plain command, with no chain, pipe, redirection, $, backtick, backslash, & or assignment, and no word of the shell such as cd or eval: put it into a script and name that, or run the other parts with the shell tool";
  if (keepsOutput(command))
    return "workit check, run and lock run write the output into a log before it is masked: name the command itself";
  if (env === undefined) return null;
  return !NAME.test(env) || LOADERS.test(env) ? `${env} cannot carry the value` : null;
};

/** What may stand between two characters of the value: a colour, or a line break with its indent. */
const GAP = new RegExp(
  String.raw`\x1B\[[0-?]{0,${KEPT}}[ -/]{0,${KEPT}}[@-~]|[\r\n][ \t]{0,${KEPT}}`,
  "gu",
);
const unit = (code: number): string => String.raw`\u${code.toString(16).padStart(4, "0")}`;

/** One character as typed, also behind backslashes, and as URLs and JSON write it. A blank can be gone with a line break. */
const typed = (char: string): string => {
  const units = Array.from({ length: char.length }, (_, at) => char.charCodeAt(at));
  const percent = Buffer.from(char).toString("hex").replace(/../gu, "%$&");
  const json = units.map((code) => String.raw`\\{1,4}${unit(code).slice(1)}`);
  const forms = [String.raw`\\{0,3}` + units.map(unit).join(""), percent, json.join("")];
  return `(?:${[...forms, ...(char === " " ? [String.raw`\+`, ""] : [])].join("|")})`;
};

/**
 * The value in Base64 that starts `before` bytes after a group of three, as in `user:value`. The
 * characters that also hold bits of a neighbour can be any.
 */
const base64 = (bytes: Buffer, before: number): string[] => {
  const any = "[A-Za-z0-9+/_-]";
  const from = Math.ceil((before * 8) / 6);
  const end = ((before + bytes.length) * 8) / 6;
  const own = Buffer.concat([Buffer.alloc(before), bytes])
    .toString("base64")
    .slice(from, Math.floor(end));
  const chars = Array.from(own, (char) =>
    char === "+" ? "(?:[+-]|%2B)" : char === "/" ? String.raw`(?:\\?/|_|%2F)` : char,
  );
  return [...(before ? [any] : []), ...chars, ...(end % 1 ? [any] : [])];
};

/** The value as typed, and as the common encoders write it, in any letter case. */
const formsOf = (value: string): RegExp => {
  const bytes = Buffer.from(value);
  const forms = [
    Array.from(value, typed),
    ...[0, 1, 2].map((before) => base64(bytes, before)),
    Array.from(bytes.toString("hex")),
  ];
  return new RegExp(forms.map((form) => form.join("")).join("|"), "gi");
};

/** Stands between the output and the copy of the value behind it: no form of a value has it. */
const END = "\0";

/** Whether `text` has no form of `value`: the first one found has to be the copy behind the text. */
const isWithout = (text: string, value: string): boolean =>
  `${text}${END}${value}`.search(formsOf(value)) === text.length + END.length;

/**
 * The text with each form of the value masked, or null. The search runs without the gaps, so any
 * number of them inside the value does not matter. A search that takes too many steps ends as if
 * nothing was there, so a copy of the value at the end, with gaps in it, has to be found too.
 * `skipped`: so many characters at the start are left out, gaps not counted.
 */
const masked = (text: string, value: string, skipped: number): string | null => {
  const doubles = (value.match(/ (?= )/gu)?.length ?? 0) + 2 * (value.split("\\").length - 1);
  if (doubles > CROWDED) return null;
  const [first, ...rest] = Array.from(value);
  const whole = `${text}${END}${first}\x1B[m\n${rest.join("")}`;
  let clean = "";
  let from = 0;
  /** Where a gap was in `clean`, and how much is gone up to there. */
  const cuts: { at: number; gone: number }[] = [];
  for (const { index, 0: gap } of whole.matchAll(GAP)) {
    clean += whole.slice(from, index);
    from = index + gap.length;
    cuts.push({ at: clean.length, gone: from - clean.length });
  }
  clean += whole.slice(from);
  const hits = Array.from(clean.matchAll(formsOf(value)), ({ index, 0: hit }) => ({
    start: index,
    end: index + hit.length,
  }));
  const end = clean.lastIndexOf(END);
  const copy = hits.pop();
  if (copy?.start !== end + 1 || copy.end !== clean.length) return null;

  let next = 0;
  let gone = 0;
  /** The place in `text`, behind a gap that is there or before it; asked from the start on. */
  const placeOf = (at: number, isBehind: boolean): number => {
    for (; next < cuts.length; next += 1) {
      if (isBehind ? cuts[next].at > at : cuts[next].at >= at) break;
      gone = cuts[next].gone;
    }
    return at + gone;
  };
  const begin = Math.min(skipped, end);
  from = begin ? placeOf(begin, true) : 0;
  let shown = "";
  for (const hit of hits) {
    if (hit.end <= begin) continue;
    if (hit.start > begin) shown += text.slice(from, placeOf(hit.start, true));
    shown += MASK;
    from = placeOf(hit.end, false);
  }
  shown += text.slice(from);
  // A colour that never ends takes the start of a value behind it, up to its first letter. So the
  // value is looked for as it stands, and without that start where the colours are gone.
  const behind = value.replace(/^[0-?]*[ -/]*[@-~]/u, "");
  const isClean =
    isWithout(shown, value) && (behind.length < LEAST || isWithout(shown.replace(GAP, ""), behind));
  return isClean ? shown : null;
};

/** `isCut`: the start of `text` is missing, so a part of the value may stand there. */
export const mask = (text: string, value: string, isCut = false): string => {
  const inner = value.trim();
  if (inner.length < MASKABLE)
    return text === "" ? "" : "[output withheld: the value is too short to mask]";
  let shown: string | null = null;
  try {
    shown = masked(text, inner, isCut ? LONGEST_FORM * inner.length : 0);
  } catch {
    // The same as a search that found too little.
  }
  if (shown === null) return WITHHELD;
  // Masked first and cut then: a cut through the value would leave a part of it.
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

type Printed = { exit: number | null; text: string; isCut: boolean };

/** Runs it to its end; rejects when it cannot be started. */
const printed = (
  { command, cwd, env }: SecretCommand,
  value: string,
  base: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Printed> =>
  new Promise((resolve, reject) => {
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
    const end = (exit: number | null): void => {
      signal?.removeEventListener("abort", stop);
      for (const timer of timers) clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exit, text: kept.toString("utf8"), isCut });
    };
    child.on("error", reject);
    child.on("close", end);
    // Something in the background may hold the output open for ever; after a stop it is ended first.
    child.on("exit", (code) => {
      timers.push(setTimeout(() => end(code), signal?.aborted ? 2 * GRACE_MS : GRACE_MS));
    });
    // A command that never reads its stdin closes the pipe.
    child.stdin.on("error", () => {});
    child.stdin.end(env === undefined ? `${value}\n` : "");
  });

/** Never throws: the message of an error can have the value in it, so none is handed on. */
export const runWithSecret = async (
  command: SecretCommand,
  value: string,
  { signal, base = process.env }: { signal?: AbortSignal; base?: NodeJS.ProcessEnv } = {},
): Promise<SecretRun> => {
  if (signal?.aborted) return { exit: null, output: "" };
  try {
    const { exit, text, isCut } = await printed(command, value, base, signal);
    return { exit, output: mask(text, value, isCut) };
  } catch {
    return null;
  }
};
