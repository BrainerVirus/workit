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
  // A `<(`/`>(` glued to a word (`--name=<(pwd)`, `"x"<(pwd)`) is read as its own word:
  // copied with a space between, the retry would split one argument in two.
  const glued = (other: [number, number] | undefined) =>
    other !== undefined && other !== span && (other[1] === span[0] || other[0] === span[1]);
  if (glued(segment.spans?.[index - 1]) || glued(segment.spans?.[index + 1])) return null;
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
 * Whether written `text` plainly means the same from any directory (#1020):
 * an allowlist, so a `cd <dir>` before it may become `--cwd <dir>`. Outside
 * single quotes and escapes it holds no `$` or backtick of any kind; outside
 * any quotes no `<(`/`>(`, no glob character, and a `~` only as a bare
 * leading `~` or `~/…` (after a `:` too, with `colons`, as in an assignment
 * value), never `~+`, `~-` or `~user`. Anything else keeps the cd.
 */
export const cwdIndependent = (text: string, colons = false): boolean => {
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "\\") index += 1;
    else if (char === "'" && !quoted) {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return false;
      index = end;
    } else if (char === '"') quoted = !quoted;
    else if (char === "$" || char === "`") return false;
    else if (quoted) continue;
    else if (/[*?[]/u.test(char) || (/[<>]/u.test(char) && text[index + 1] === "(")) return false;
    else if (char === "~") {
      const start = index === 0 || (colons && text[index - 1] === ":");
      if (!start || !/^(?:\/|:|$)/u.test(text.slice(index + 1, index + 2))) return false;
    }
  }
  return !quoted;
};

/**
 * A value no reader takes for a path: a number, a flag word, a bare option or
 * one with a number (`--max-old-space-size=4096`), nothing. An option with any
 * other value (`--require=./hook.js`) may name a relative path.
 */
const NOT_A_PATH = /^(?:\d*|true|false|yes|no|on|off|-[\w-]*(?:=\d+)?)$/iu;

/**
 * Whether a leading assignment, as written, means the same from any
 * directory, so a `cd <dir> &&` before the call may become its `--cwd`
 * (#1020): cwdIndependent (so no variable), and each `:`-part absolute, a
 * bare `~`/`~/…`, or a value that is clearly no path (`CI=1`). A bare word
 * such as `CFG=x` may be a relative path: not cwd-free.
 */
export const cwdFreeAssignment = (text: string, value: string): boolean => {
  const written = text.replace(/^[A-Za-z_]\w*=/u, "");
  if (!cwdIndependent(written, true)) return false;
  const quotes = /['"\\]/u.test(written);
  const parts = value.replace(/^[A-Za-z_]\w*=/u, "").split(":");
  // An empty part among several (`PATH=/opt/bin:`, `:/x`, `/a::/b`) is the cwd in a search path.
  return parts.every(
    (part) =>
      part.startsWith("/") ||
      (!quotes && /^~(?:\/|$)/u.test(part)) ||
      ((part !== "" || parts.length === 1) && NOT_A_PATH.test(part)),
  );
};

/**
 * Whether a `cd` directory, as written, is one certain word (#1020), so
 * `--cwd <it>` names the directory the cd entered (both expand it in the
 * start directory): wholly quoted (`"$W"`), or with no `$`, backtick, glob,
 * `<(`, `~+`/`~-` (cwdIndependent) and no unquoted brace. An unquoted unset
 * variable, or a glob or brace with several matches, could make `--cwd` take
 * other words.
 */
/** Whether every `$` and backtick in a double-quoted word is a plain `$NAME` or `${NAME}` expansion. */
const plainQuotedExpansions = (text: string): boolean => {
  const bare = text.replaceAll(/\\./gu, "").replaceAll(/\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/gu, "");
  return !bare.includes("$") && !bare.includes("`");
};

export const certainDir = (text: string, value: string): boolean =>
  value !== "" &&
  !value.startsWith("-") &&
  // A double-quoted dir is one word only when its expansions are plain $NAME or ${NAME}:
  // "$@", "${@:2}", "${a[@]%x}" and the like can expand to no word, so --cwd would take the next one.
  ((/^(?:"(?:[^"\\]|\\.)*"|'[^']*')$/u.test(text) &&
    (text.startsWith("'") || plainQuotedExpansions(text))) ||
    (cwdIndependent(text) &&
      !/[{}]/u.test(text.replaceAll(/'[^']*'|"(?:[^"\\]|\\.)*"|\\./gu, ""))));

/** The names segments set for later ones: `NAME=…` alone, or after export/declare/local/readonly. */
export const namesSet = (segments: readonly Segment[]): Set<string> => {
  const names = new Set<string>();
  for (const { words } of segments) {
    const at = /^(?:export|declare|typeset|local|readonly)$/u.test(words[0] ?? "") ? 1 : 0;
    const assigns = words.slice(at).filter((word) => /^[A-Za-z_]\w*=/u.test(word));
    // `A=1 cmd` sets A for cmd alone; only a segment of assignments sets it for later ones.
    if (at === 1 || assigns.length === words.length)
      for (const word of assigns) names.add(word.slice(0, word.indexOf("=")));
    if (words[0] === "read" || words[0] === "mapfile")
      for (const word of words.slice(1)) if (/^[A-Za-z_]\w*$/u.test(word)) names.add(word);
  }
  return names;
};

/** A tail word plainly no path: a count, or a bare flag with no value in it. */
const NO_PATH = /^(?:\d+|-[A-Za-z0-9-]*)$/u;

/**
 * Whether the command after a call's `--`, its words as written (each already
 * cwdIndependent), runs the same after a cd moved to `--cwd` (#1020). Its
 * command is found on PATH (no `/`) or absolute. For `workit check` the rest
 * may be anything: an ad-hoc check spawns it in `--cwd` (main.ts resolves
 * io.cwd from `--cwd`, verbs/check.ts runs it with `cwd: io.cwd`), the
 * directory the cd entered, so a relative `VERSION` or `src/a.ts` names the
 * same file. Another verb's tail keeps the old rule: each word a count, a bare
 * flag, absolute or a bare leading `~/`.
 */
export const cwdFreeTail = (texts: readonly string[], check = false): boolean => {
  const [command = "", ...args] = texts;
  if (command.includes("/") && !command.startsWith("/")) return false;
  return check || args.every((text) => NO_PATH.test(text) || /^(?:\/|~(?:\/|$))/u.test(text));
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
