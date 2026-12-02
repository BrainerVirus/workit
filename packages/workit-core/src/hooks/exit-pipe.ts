// A Workit verb whose exit code is its answer (`ci wait`, `check`, `pr merge`,
// `release …`, `verify-delivery`) piped into `tail` or `head` (#912): the
// pipeline's status is the filter's, so a refused or red call reads as exit 0
// ("CI finished"). Denied with the unpiped call, never rewritten: Claude Code
// auto mode refuses a hook-changed call (#908), and every host can deny. The
// filter may sit anywhere later in the pipeline (`| tee log | tail`), the call
// inside a group (`(workit ci wait) | tail`); `set -o pipefail` first keeps
// the exit code, so it is left alone.
import { cwdFreeAssignment, retryWord } from "./cwd-normalize";
import type { HookDecision } from "./protocol";
import { segmentsOf, type ShellDialect } from "./shell-words";

/** Verb paths whose exit code an agent acts on. */
const EXIT_VERBS: readonly (readonly string[])[] = [
  ["ci", "wait"],
  ["check"],
  ["pr", "merge"],
  ["release"],
  ["verify-delivery"],
];

const base = (word = "") => word.split(/[\\/]/u).at(-1) ?? "";

/** The words after `workit`, global `--json`/`--cwd <dir>` skipped, as the verb path. */
const verbPath = (words: readonly string[]): string[] => {
  const path: string[] = [];
  for (let at = 0; at < words.length && path.length < 2; at += 1) {
    const word = words[at];
    if (word === "--") break;
    if (word === "--cwd") at += 1;
    else if (!word.startsWith("-")) path.push(word);
  }
  return path;
};

/** A word as the retry spells it, its expansion kept (#1020); null when no spelling is sure. */
type Spelled = string | null;

/** A segment's words spelled for the retry: `env` the leading assignments, `call` from `workit` on. */
type Call = { env: Spelled[]; call: Spelled[]; words: string[]; cwdFree: boolean };

/** The exit-code-bearing `workit` call in `words` (env assignments kept apart), or null. */
const exitCall = (words: readonly string[], expands: readonly number[] = []): Call | null => {
  let at = 0;
  while (at < words.length && /^[A-Za-z_]\w*=/u.test(words[at])) at += 1;
  if (!/^workit(?:-cli)?$/u.test(base(words[at]))) return null;
  const path = verbPath(words.slice(at + 1));
  if (!EXIT_VERBS.some((verb) => verb.every((word, index) => path[index] === word))) return null;
  const spell = (word: string, index: number) =>
    retryWord(word, expands.includes(index), index < at);
  return {
    env: words.slice(0, at).map(spell),
    call: words.slice(at).map((word, index) => spell(word, at + index)),
    words: words.slice(at),
    cwdFree: words.slice(0, at).every(cwdFreeAssignment),
  };
};

const setsPipefail = (words: readonly string[]): boolean =>
  words[0] === "set" &&
  words.some((word, at) => word === "pipefail" && /^-[a-z]*o$/u.test(words[at - 1] ?? ""));

/** A literal `cd <dir>` before the call: its dir as the retry spells it (`<dir>` when the shell decides). */
type Found = Call & { dir: string | null };

/**
 * The retry: the call alone with its leading assignments, verb first, with
 * `--cwd <dir>` for a `cd <dir>` before it (the `cd` kept when an assignment's
 * value reads the cwd); null when a word has no sure spelling.
 */
const retryOf = ({ env, call, words, dir, cwdFree }: Found): string | null => {
  if ([...env, ...call].includes(null)) return null;
  const at = words[1]?.startsWith("-") ? 1 : 2;
  const moved = dir !== null && !words.includes("--cwd") && cwdFree;
  const spelled = ["workit", ...call.slice(1)] as string[];
  const body = moved ? [...spelled.slice(0, at), "--cwd", dir, ...spelled.slice(at)] : spelled;
  const line = [...(env as string[]), ...body].join(" ");
  return dir !== null && !moved && !words.includes("--cwd") ? `cd ${dir} && ${line}` : line;
};

/** A `cd` segment's directory for the retry: spelled to expand the same, or `<dir>`. */
const cdDir = (words: readonly string[], expands: readonly number[] = []): string | null => {
  if (words.length !== 2 || words[0] !== "cd") return null;
  const dir = words[1] ?? "";
  return (!dir.startsWith("-") && retryWord(dir, expands.includes(1))) || "<dir>";
};

/**
 * The deny for an exit-code-bearing Workit call piped into `tail`/`head`,
 * naming that call alone, or null.
 */
export function exitPipeGate(
  command: string,
  dialect: ShellDialect = "posix",
): HookDecision | null {
  if (!/\bworkit/u.test(command) || !/\b(?:tail|head)\b/u.test(command)) return null;
  const groups: (Found | null)[] = [];
  let carry: Found | null = null;
  let pipefail = false;
  let dir: string | null = null;
  for (const segment of segmentsOf(command, dialect)) {
    if (segment.unanalyzable) return null;
    let words = segment.words;
    let closes = segment.group === "close";
    if (segment.group === "open") {
      groups.push(null);
      continue;
    }
    if (words[0] === "{") {
      groups.push(null);
      words = words.slice(1);
    } else if (words[0] === "}") {
      closes = true;
      words = words.slice(1);
    }
    if (closes) {
      const inner = groups.pop() ?? null;
      // A call in a nested group is the enclosing group's call too: `( (workit …) ) | tail`.
      if (inner && groups.length) groups[groups.length - 1] = inner;
      carry = segment.pipe ? (inner ?? carry) : null;
      continue;
    }
    // Redirects alone after a group close (`( … ) 2>&1 | x`) leave its output flowing.
    if (!words.length && !segment.stdin && !segment.subs) continue;
    if (setsPipefail(words)) pipefail = true;
    const filter = base(words[0]);
    if (carry && !pipefail && (filter === "tail" || filter === "head")) {
      const retry = retryOf(carry);
      return {
        kind: "deny",
        reason: `workit exit-pipe: piping \`workit ${verbPath(carry.words.slice(1)).join(" ")}\` into ${filter} hides its exit code.\n${retry ? `Retry as: ${retry}` : `Why: run the same call without the \`| ${filter}\`, its words as you wrote them.`}`,
        unblock: retry,
      };
    }
    const offset = segment.words.length - words.length;
    const expands = (segment.expands ?? []).map((index) => index - offset);
    const call = exitCall(words, expands);
    const found = call ? { ...call, dir } : null;
    if (found && groups.length) groups[groups.length - 1] = found;
    // The output flows on through `tee`, `grep` and the like.
    carry = segment.pipe ? (found ?? carry) : null;
    dir = cdDir(words, expands);
  }
  return null;
}
