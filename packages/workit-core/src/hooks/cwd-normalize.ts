// `cd <dir> && workit <args>` → `workit <verb> --cwd <dir> <rest>` (issue #388).
// On Claude Code the compound does not match a `Bash(workit …)` allow rule
// (every subcommand must match, and a `cd` outside the working dirs breaks
// it), so the auto-mode classifier judged it. The rewrite is exact and
// conservative: one literal directory, one workit call, and only read-only
// filters after it. Anything else is left alone. Pure string work.
// Under Claude Code auto mode, which refuses a hook-rewritten call (#908),
// the hook denies with the rewrite as `Retry as:` instead (hooks/handle.ts).
//
// The verb goes first (issue #297): Workit's enumerated host rules, such as
// `Bash(workit git *)`, cannot match a variable directory before the verb.
// `--cwd` and `--json` mean the same anywhere before `--` (main.ts
// parseGlobals), so moving them never changes what runs.
import { WORKIT_ALLOWED_VERBS } from "./delivery-verbs";
import { segmentsOf, type Segment } from "./shell-words";

// A directory spelled as one literal word: bare, '…' or "…" with no expansion.
// Windows (Git Bash): a `~` only after a letter or digit (a short name such as
// `RUNNER~1`, never a tilde prefix), and a backslash only inside quotes
// (`"C:\Users\dev"`), never one that escapes something in "…".
const DIR = String.raw`(?:[A-Za-z0-9_./@%+:,=-]|(?<=[A-Za-z0-9])~)+|'[^'$${"`"}\n]*'|"(?:[^"$${"`"}\\!\n]|\\(?=[^"$${"`"}\\!\n]))*"`;
const COMPOUND = new RegExp(String.raw`^\s*cd\s+(${DIR})\s*&&\s*(workit(?:\s[\s\S]*)?)$`, "u");

/** A control, format or line-separator character: a retry carrying one could hide or split a line. */
const UNSAFE = /[\p{Cf}\p{Zl}\p{Zp}]|[^\P{Cc}\n]/u;
const newlines = (text: string) => text.split("\n").length - 1;

/**
 * Word `index` of `segment` (read with `spans`) as `command` wrote it (#1020):
 * its quotes, escapes, `~` and `$` exactly as typed, so a retry built from it
 * means the same. Null when a retry cannot carry it: a control character, or
 * a newline outside quotes (a line continuation).
 */
export const writtenWord = (command: string, segment: Segment, index: number): string | null => {
  const span = segment.spans?.[index];
  if (!span) return null;
  const text = command.slice(span[0], span[1]);
  const value = segment.words[index] ?? "";
  return UNSAFE.test(text) || newlines(text) !== newlines(value) ? null : text;
};

/**
 * The words at `indexes` as written, a brace expansion's words once (they
 * share their text), or null when one cannot be carried.
 */
export const writtenWords = (
  command: string,
  segment: Segment,
  indexes: readonly number[],
): string[] | null => {
  const texts: string[] = [];
  let last: [number, number] | undefined;
  for (const index of indexes) {
    const span = segment.spans?.[index];
    if (span && span === last) continue;
    last = span;
    const text = writtenWord(command, segment, index);
    if (text === null) return null;
    texts.push(text);
  }
  return texts;
};

/**
 * Whether written `text` makes the shell read the directory it runs in: a
 * command substitution, `$PWD`/`$OLDPWD` or an unquoted glob outside single
 * quotes and escapes. Moving a `cd <dir>` before it to `--cwd <dir>` would
 * change what it reads (#1020).
 */
export const readsCwd = (text: string): boolean => {
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const rest = text.slice(index);
    if (char === "\\") index += 1;
    else if (char === "'" && !quoted) {
      // `'…'` and `$'…'` are literal.
      const end = text.indexOf("'", index + 1);
      index = end < 0 ? text.length : end;
    } else if (char === '"') quoted = !quoted;
    else if (char === "`" || /^\$(?:\(|\{?(?:OLD)?PWD\b)/u.test(rest)) return true;
    else if (!quoted && /[*?[]/u.test(char)) return true;
  }
  return false;
};

/** A value no reader takes for a path: a number, a flag word, an option, nothing. */
const NOT_A_PATH = /^(?:\d*|true|false|yes|no|on|off|-.*)$/iu;

/**
 * Whether a leading assignment, as written, means the same from any
 * directory, so a `cd <dir> &&` before the call may become its `--cwd`
 * (#1020): nothing that reads the cwd, and each `:`-part absolute, a bare
 * `~…`, a variable, or a value that is clearly no path (`CI=1`). A bare word
 * such as `CFG=x` may be a relative path: not cwd-free.
 */
export const cwdFreeAssignment = (text: string, value: string): boolean => {
  const written = text.replace(/^[A-Za-z_]\w*=/u, "");
  if (readsCwd(written)) return false;
  const quotes = /['"\\]/u.test(written);
  return value
    .replace(/^[A-Za-z_]\w*=/u, "")
    .split(":")
    .every(
      (part) =>
        /^(?:\/|\$\{?\w)/u.test(part) || (!quotes && part.startsWith("~")) || NOT_A_PATH.test(part),
    );
};

// `workit` then `--json` / `--cwd <dir>` globals, then the verb.
const GLOBALS_FIRST = new RegExp(
  String.raw`^(\s*workit)((?:\s+(?:--json|--cwd(?:=|\s+)(?:${DIR})))+)\s+([a-z][a-z-]*)(?=\s|$)`,
  "u",
);
const VERB_FIRST = /^((?:--json\s+)*)([a-z][a-z-]*)(?=\s|$)/u;
const VERBS = new Set<string>(WORKIT_ALLOWED_VERBS);
const FILTERS = new Set(["tail", "head", "grep"]);

const clean = (s: Segment): boolean =>
  !s.unanalyzable && !s.group && !s.subs?.length && !s.stdin?.length && !s.redirects.length;

// A filter that reads only stdin, so moving the cwd cannot change what it
// reads: flags and counts for tail/head, one pattern for grep (no -r/-R/-f).
const stdinOnly = (words: readonly string[]): boolean => {
  const [name, ...args] = words;
  const operands = args.filter((w) => !w.startsWith("-"));
  if (name === "grep")
    return operands.length <= 1 && !args.some((w) => /^-[^-]*[rRf]|^--(recursive|file)/u.test(w));
  return operands.every((w) => /^\d+$/u.test(w)) && !args.some((w) => w.startsWith("--output"));
};

/**
 * The command rewritten to `workit <verb> --cwd <dir> …` (`workit --cwd <dir>
 * …` for a verb no host rule lists), or null when it is not exactly
 * `cd <literal dir> && workit … [2>&1] [| tail|head|grep …]*`.
 */
export const cwdRewrite = (command: string): string | null => {
  const match = COMPOUND.exec(command);
  const dir = match?.[1];
  const rest = match?.[2];
  if (!dir || !rest || dir.startsWith("-")) return null;
  // `2>&1` is the only redirect, `|` the only operator: no `&`, `;`, `<`, `>`, backtick or
  // newline outside quotes (a quoted `<email>` trailer is text; substitutions fail `clean`).
  if (/[&;<>`\n]/u.test(rest.replaceAll("2>&1", "").replaceAll(/'[^']*'|"([^"\\]|\\.)*"/gu, "")))
    return null;
  const segments = segmentsOf(rest);
  const [head, ...filters] = segments;
  if (!head || head.words[0] !== "workit") return null;
  if (!segments.every(clean)) return null;
  if (!segments.slice(0, -1).every((s) => s.pipe)) return null;
  if (!filters.every((s) => FILTERS.has(s.words[0] ?? "") && stdinOnly(s.words))) return null;
  // A `cd` to the absolute --cwd the call already names is dropped; another --cwd keeps it
  // (a relative one resolves against the cd'd dir, so dropping the cd would move the call).
  // A relative one is thus not rewritten, so its `|| git commit` fallback gets no #803 named-call deny.
  const at = head.words.indexOf("--cwd");
  if (at >= 0) {
    const bare = dir.replace(/^(['"])(.*)\1$/u, "$2");
    return bare[0] === "/" && head.words[at + 1] === bare ? rest : null;
  }
  if (head.words.some((w) => w.startsWith("--cwd="))) return null;
  const args = rest.slice("workit".length).trimStart();
  const verb = VERB_FIRST.exec(args);
  if (!verb?.[2] || !VERBS.has(verb[2])) return `workit --cwd ${dir} ${args}`.trimEnd();
  const json = verb[1] ? " --json" : "";
  return `workit ${verb[2]} --cwd ${dir}${json}${args.slice(verb[0].length)}`.trimEnd();
};

/**
 * `workit --cwd <dir> <verb> …` (with any `--json` there) rewritten with the
 * verb first, for a verb the host rules list; null otherwise. Only the words
 * before the first verb move, and only in a command that is that one call
 * (no `;`, `&&`, `|`, newline, substitution or redirect).
 */
export const verbFirst = (command: string): string | null => {
  const match = GLOBALS_FIRST.exec(command);
  const [whole, lead, globals, verb] = match ?? [];
  if (!whole || !verb || !VERBS.has(verb) || !globals?.includes("--cwd")) return null;
  const segments = segmentsOf(command);
  if (segments.length !== 1 || !segments.every(clean)) return null;
  return `${lead} ${verb}${globals}${command.slice(whole.length)}`;
};

// `[cd <dir> && ]npx [-y|--yes] @workit-dev/cli[@ver]` at the head of the command.
const NPX = new RegExp(
  String.raw`^(\s*(?:cd\s+(?:${DIR})\s*&&\s*)?)npx(?:\s+(?:-y|--yes))*\s+@workit-dev\/cli(?:@[\w.-]+)?(?=\s|$)`,
  "u",
);

/**
 * `npx -y @workit-dev/cli …` as the `workit …` call it runs (then through
 * cwdRewrite / verbFirst), for a caller that saw `workit` on PATH; null for
 * any other shape, or when a package-runner call would remain.
 */
export const npxWorkit = (command: string): string | null => {
  const match = NPX.exec(command);
  if (!match) return null;
  const call = `${match[1]}workit${command.slice(match[0].length)}`;
  const left = segmentsOf(call).some(
    (s) => s.unanalyzable || s.words.some((w) => /^(npx|@workit-dev\/cli(@\S*)?)$/u.test(w)),
  );
  return left ? null : (cwdRewrite(call) ?? verbFirst(call) ?? call);
};

/** `git [-C dir] <verb> …` that changes the repo; a listing (`branch`, `tag -l`, `stash list`) does not. */
const MUTATING_GIT =
  /^git( -\S+| -[Cc] \S+)* (commit|push|add|switch|checkout|merge|rebase|reset|cherry-pick|revert|branch .*(-[dDmM]|--delete|--move)\b|tag (?!-l\b|--list)|stash(?! (list|show)\b))/u;

/**
 * For `cd <literal dir> && workit … || git <mutating verb> …` (or `;`), the
 * raw-git fallback #793 is about: the leading workit call as one `--cwd`
 * call. Null for every other shape, which keeps its earlier handling.
 */
export const cdWorkitSplit = (command: string): string | null => {
  const match = COMPOUND.exec(command);
  const dir = match?.[1];
  const rest = match?.[2];
  if (!dir || !rest || cwdRewrite(command) !== null) return null;
  const whole = segmentsOf(rest);
  // A cut inside quotes changes the words of a segment it keeps: not a call boundary.
  const boundary = (head: string): boolean =>
    segmentsOf(head).every((s, at) => s.words.join("\0") === whole[at]?.words.join("\0"));
  for (const op of rest.matchAll(/\|\||;/gu)) {
    const head = rest.slice(0, op.index).trimEnd();
    const call = cwdRewrite(`cd ${dir} && ${head}`);
    if (!call || !boundary(head)) continue;
    const next = segmentsOf(rest.slice(op.index + op[0].length))[0];
    return next && MUTATING_GIT.test(next.words.join(" ")) ? call : null;
  }
  return null;
};
