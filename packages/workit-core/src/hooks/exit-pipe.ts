// A Workit verb whose exit code is its answer (`ci wait`, `check`, `pr merge`,
// `release …`, `verify-delivery`) piped into `tail` or `head` (#912): the
// pipeline's status is the filter's, so a refused or red call reads as exit 0
// ("CI finished"). Denied with the unpiped call, never rewritten: Claude Code
// auto mode refuses a hook-changed call (#908), and every host can deny. The
// filter may sit anywhere later in the pipeline (`| tee log | tail`), the call
// inside a group (`(workit ci wait) | tail`); `set -o pipefail` first keeps
// the exit code, so it is left alone.
import {
  certainDir,
  cwdFreeAssignment,
  cwdFreeTail,
  cwdIndependent,
  namesSet,
  writtenWord,
  writtenWords,
} from "./cwd-normalize";
import { identityEnvChange } from "./identity-env";
import type { HookDecision } from "./protocol";
import { segmentsOf, type Segment, type ShellDialect } from "./shell-words";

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

/**
 * Whether a retry leaves out a leading `NAME=` (#1020): the identity guard
 * refuses a workit call that sets an identity, host or state variable
 * (WORKIT_SESSION_ID, CLAUDECODE, HOME…), so carrying it would be denied again.
 */
export const identityAssignment = (name: string): boolean =>
  identityEnvChange(`${name}=x workit`) !== null;

/** The `Why:` line for the assignments a retry left out, or "". */
export const identityWhy = (names: readonly string[]): string =>
  names.length
    ? `\nWhy: the retry leaves out ${names.join(", ")}: the identity guard refuses a workit call that sets ${names.length === 1 ? "it" : "them"}.`
    : "";

/**
 * The exit-code-bearing `workit` call in `segment` (its words from `first`,
 * env assignments up to `at`), or null.
 */
type Call = { segment: Segment; first: number; at: number };

const exitCall = (segment: Segment, first: number): Call | null => {
  const { words } = segment;
  let at = first;
  while (at < words.length && /^[A-Za-z_]\w*=/u.test(words[at])) at += 1;
  if (!/^workit(?:-cli)?$/u.test(base(words[at]))) return null;
  const path = verbPath(words.slice(at + 1));
  return EXIT_VERBS.some((verb) => verb.every((word, index) => path[index] === word))
    ? { segment, first, at }
    : null;
};

/** Whether `segment` ends at a single `&` (`cd r & workit …`): it ran in its own process. */
const backgrounded = (command: string, segment: Segment): boolean => {
  const ends = [...(segment.spans ?? []), ...(segment.redirectSpans ?? [])].map(([, end]) => end);
  return /^[ \t]*&(?![&>])/u.test(command.slice(Math.max(0, ...ends)));
};

const setsPipefail = (words: readonly string[]): boolean =>
  words[0] === "set" &&
  words.some((word, at) => word === "pipefail" && /^-[a-z]*o$/u.test(words[at - 1] ?? ""));

/**
 * `cd`: the `cd <dir>` segment right before the call (null for none, undefined
 * for one it cannot carry); `set`: the names earlier steps set.
 */
type Found = Call & { cd: Segment | null | undefined; set: ReadonlySet<string> };

/** What the retry is: the command, or null with the variable an earlier step sets that the call reads. */
type Retry = { retry: string | null; dropped: string[]; reads?: string };

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/** Whether a `--cwd` value, as written, names the same directory from anywhere (never `~+`/`~-`). */
const absoluteCwd = (text: string, value: string) =>
  cwdIndependent(text) && (/^(?:\/|[A-Za-z]:[\\/])/u.test(value) || /^~(?:\/|$)/u.test(text));

/**
 * The retry, built from the command as written (#1020): the call alone, its
 * leading assignments and words copied as typed (an identity assignment left
 * out), verb first. A `cd <dir>` before it becomes `--cwd <dir>`, the dir as
 * written, only when the dir is one certain word (certainDir) and every
 * word and assignment plainly means the same from any directory
 * (cwdIndependent, cwdFreeTail after `--`); anything uncertain keeps the
 * `cd <dir> &&` as written. Null when a word cannot be carried.
 */
const retryOf = (command: string, found: Found): Retry => {
  const { segment, first, at, cd, set } = found;
  const { words } = segment;
  const dropped: string[] = [];
  const env = range(first, at).filter((index) => {
    const name = words[index].slice(0, words[index].indexOf("="));
    if (!identityAssignment(name)) return true;
    dropped.push(name);
    return false;
  });
  const envText = writtenWords(command, segment, env);
  const callText = writtenWords(command, segment, range(at + 1, words.length));
  const dir = cd ? writtenWord(command, cd, 1) : "";
  if (!envText || !callText || cd === undefined || dir === null) return { retry: null, dropped };
  // A variable an earlier step sets (`X=v; workit … $X`, `W=r; cd "$W"`) is unset in a call of its own.
  const reads = [dir, ...envText, ...callText]
    .flatMap((text) => [...text.matchAll(/\$\{?(\w+)/gu)].map((match) => match[1] ?? ""))
    .find((name) => set.has(name));
  if (reads) return { retry: null, dropped, reads };
  const call = words.slice(at + 1);
  const verbAt = call[0]?.startsWith("-") ? 0 : 1;
  const plain = (body: string[]) => [...envText, "workit", ...body].join(" ");
  if (!cd) return { retry: plain(callText), dropped };
  const check = verbPath(call)[0] === "check";
  // The `--cwd` values before `--`, as written: one relative resolves against the cd's dir.
  const cwds = range(at + 1, words.length).filter(
    (index) =>
      words.slice(at + 1, index).every((word) => word !== "--") &&
      (words[index - 1] === "--cwd" || words[index].startsWith("--cwd=")),
  );
  const moves =
    certainDir(dir, cd.words[1] ?? "") &&
    env.every((index, n) => cwdFreeAssignment(envText[n] ?? "", words[index])) &&
    callText.every((text) => cwdIndependent(text)) &&
    // The tail after `--`, as written (a brace word is one text), names no relative path.
    (!call.includes("--") ||
      (callText.includes("--") &&
        cwdFreeTail(callText.slice(callText.indexOf("--") + 1), check))) &&
    cwds.every((index) => {
      const text = writtenWord(command, segment, index) ?? "";
      return absoluteCwd(text.replace(/^--cwd=/u, ""), words[index].replace(/^--cwd=/u, ""));
    });
  if (!moves) return { retry: `cd ${dir} && ${plain(callText)}`, dropped };
  // An absolute `--cwd` already says where it runs: the cd adds nothing.
  if (cwds.length) return { retry: plain(callText), dropped };
  return {
    retry: plain([...callText.slice(0, verbAt), "--cwd", dir, ...callText.slice(verbAt)]),
    dropped,
  };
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
  let cd: Segment | null | undefined = null;
  const seen: Segment[] = [];
  // `cd x || workit …` runs the call only where the cd failed: no cd to carry.
  const chained = !command.includes("||");
  for (const segment of segmentsOf(command, dialect, { spans: true })) {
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
      // A cd inside a subshell (`(cd r) && workit …`) never moved the call.
      if (segment.group === "close" && cd) cd = undefined;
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
      const { retry, dropped, reads } = retryOf(command, carry);
      const verb = verbPath(carry.segment.words.slice(carry.at + 1)).join(" ");
      const why = reads
        ? `Why: an earlier step sets $${reads}, which the call reads: run the same command without the \`| ${filter}\`, that step kept.`
        : `Why: run the same call without the \`| ${filter}\`, its words as you wrote them.`;
      return {
        kind: "deny",
        reason: `workit exit-pipe: piping \`workit ${verb}\` into ${filter} hides its exit code.\n${retry ? `Retry as: ${retry}` : why}${identityWhy(dropped)}`,
        unblock: retry,
      };
    }
    const call = exitCall(segment, segment.words.length - words.length);
    const found = call ? { ...call, cd, set: namesSet(seen) } : null;
    seen.push(segment);
    if (found && groups.length) groups[groups.length - 1] = found;
    // The output flows on through `tee`, `grep` and the like.
    carry = segment.pipe ? (found ?? carry) : null;
    // A `cd <dir>` (`&&` or `;`) right before the call is where it runs; an earlier cd
    // (`cd r && make; workit …`) or any other leaves it unknown.
    const clean =
      chained &&
      words === segment.words &&
      words.length === 2 &&
      !segment.pipe &&
      !backgrounded(command, segment);
    if (words[0] === "cd") cd = clean && cd === null ? segment : undefined;
    else if (cd) cd = undefined;
  }
  return null;
}
