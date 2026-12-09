// The calls a host asks about on the action itself (#864, decisions
// mwf752f2 and mwf752sv): one prompt on the call, showing its full text, and
// a yes runs it in that same call: the `workit youtrack` writes,
// `workit sessions time … --log` (#1057 step 10),
// `workit release notes approve <v>` and `workit pr merge --unreported-ok`
// (#1038: merging a head whose CI never reported).
//
// A host acts only on one plain call: anything around it (a chain, a pipe, a
// redirect, a substitution, a variable, a leading cd, a shell's -c script)
// could change what runs or repeat it, so the hook denies it and names the
// plain form. A trailing read-only filter (`| tail -5`, `| head -n 20`)
// reads the output and neither changes nor repeats the call, so it keeps a
// call plain; `2>&1` is no redirect the tokenizer records. Global options before the verb (`--json`, `--cwd`,
// `--session`) are the CLI's own and keep a call plain, and so is a `--cwd` after the verb
// (`workit release --cwd <dir> notes approve <v>`, the spelling the cwd rewrite teaches, #1019):
// the CLI takes `--cwd` out wherever it stands before `--`, and the last one is where it runs.
import { createHash } from "node:crypto";
import path from "node:path";
import { youTrackWritesMode } from "../autonomy";
import { unreportedChecksMode } from "../core/grant-seal";
import { canonicalJson } from "../core/task-contract";
import {
  certainDir,
  cwdIndependent,
  namesSet,
  writtenWord,
  writtenWords,
} from "../hooks/cwd-normalize";
import { segmentsOf, type Segment, type ShellDialect } from "../hooks/shell-words";
import { isWorkitWord, verbIndex } from "./call";
import {
  isReleaseNotesApprove,
  releaseNotesAskAt,
  releaseNotesCheckout,
} from "./release-notes-ask";
import type { ApprovalKind } from "./store";
import {
  isSessionsLogCall,
  isYouTrackWriteVerb,
  sessionsTimeAsk,
  youTrackAsk,
} from "./youtrack-ask";

export type InlineCall =
  /**
   * Exactly `workit [globals] <verb> …`: the words the verb's router passes
   * on (a leading `--json` moved after the verb, as the CLI does), and the
   * leading `--cwd` the CLI runs in.
   */
  | { plain: true; words: string[]; cwd: string | null }
  /**
   * The call inside something else: the plain command to run instead, built
   * from the words as written (#1020), and the verb's words. `file`: an
   * earlier step in the command writes this file the call reads (as written),
   * so that step runs first. `first`: the call the deny names as its unblock
   * (#1013): one plain call, the verb and its literal sub-verb words before
   * `--cwd`; where a word reads the cwd (`$…`, a glob, `~+`) it keeps the
   * leading `cd` as written, as `fix` does, since `--cwd` would change it.
   */
  | { plain: false; fix: string; first: string; words: string[]; file?: string };

/** What the host shows and binds for one call. */
export type InlineAsk = {
  kind: ApprovalKind;
  action: string;
  text: string;
  argvHash: string;
  contentHash: string;
};

/** `workit release notes approve …`: a user-only call whose host ask replaces the user-only one. */
export const isReleaseNotesCall = (words: readonly string[]): boolean =>
  words[0] === "release" && isReleaseNotesApprove(words.slice(1));

/** `workit pr merge … --unreported-ok` (#1038): the user's yes to merge a head whose CI never reported. */
export const isUnreportedMergeCall = (words: readonly string[]): boolean => {
  if (words[0] !== "pr" || words[1] !== "merge") return false;
  const end = words.indexOf("--");
  return (end < 0 ? words : words.slice(0, end)).includes("--unreported-ok");
};

/** Whether `words` (past `workit`) is a call asked on itself. */
const asked = (words: readonly string[]): boolean =>
  (words[0] === "youtrack" && isYouTrackWriteVerb(words[1])) ||
  isSessionsLogCall(words) ||
  isReleaseNotesCall(words) ||
  isUnreportedMergeCall(words);

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * The ask for `workit pr merge <args>` with `--unreported-ok` in the checkout
 * of `cwd` (#1038), as the hook shows it and the verb binds its yes: the
 * call's words (`--json` aside) and the checkout's git common dir, so a yes
 * covers this one call in this repository. Null when the checkout cannot be
 * read.
 */
export const unreportedMergeAsk = (args: readonly string[], cwd: string): InlineAsk | null => {
  const checkout = releaseNotesCheckout(cwd);
  if (!checkout) return null;
  const words = args.filter((word) => word !== "--json");
  const action = ["workit pr merge", ...words].join(" ");
  return {
    kind: "unreported-checks",
    action,
    text: `Yes lets this one call merge although CI never reported on the PR's head:\n\n  ${action}\n\nWorkit still refuses if any check failed or still runs, or if CI was awaited less than 20 minutes; the override and its reason are recorded in the ledger.`,
    argvHash: sha256(canonicalJson(words)),
    contentHash: sha256(canonicalJson({ args: words, checkout })),
  };
};

/**
 * `word` as one literal word of `dialect`, so it reads back unchanged: single
 * quotes in both (a Windows path's `\` is an escape bash eats bare), an inner
 * `'` spelled `'\''` in bash and `''` in PowerShell.
 */
const quote = (word: string, dialect: ShellDialect): string => {
  if (/^[\w@%+=:,./-]+$/u.test(word)) return word;
  return `'${word.replaceAll("'", dialect === "powershell" ? "''" : `'\\''`)}'`;
};

/**
 * The file, as written, that an earlier step writes and the call names (a
 * `>` redirect or a `tee` operand), or null (#1020). Only the file is named:
 * the step itself is never printed as a command to run.
 */
const producedFile = (
  command: string,
  before: readonly Segment[],
  words: readonly string[],
): string | null => {
  const named = (target: string) =>
    words.some((word) => word === target || word.endsWith(`=${target}`));
  for (const segment of before) {
    const tee = (segment.words[0] ?? "").split(/[\\/]/u).at(-1) === "tee";
    const found = segment.redirects.findIndex(named);
    const span = found >= 0 ? segment.redirectSpans?.[found] : undefined;
    if (span) return command.slice(span[0], span[1]);
    const operand = tee
      ? segment.words.findIndex((word, index) => index > 0 && !word.startsWith("-") && named(word))
      : -1;
    if (operand > 0) return writtenWord(command, segment, operand) ?? "a file the call reads";
  }
  return null;
};

/** `call` as the CLI's router hands it on: a leading `--json` goes after the verb, before any `--`. */
const routed = (call: string[], globals: readonly string[]): string[] => {
  if (!globals.includes("--json") || call.slice(1).includes("--json")) return call;
  const end = call.indexOf("--");
  return end < 0 ? [...call, "--json"] : [...call.slice(0, end), "--json", ...call.slice(end)];
};

/**
 * The indexes of the call's words from the verb at `at` as the CLI's router
 * hands them on: every `--cwd <dir>` / `--cwd=<dir>` before `--` left out.
 */
const keptIndexes = (words: readonly string[], at: number): number[] => {
  const kept: number[] = [];
  for (let index = at; index < words.length; index += 1) {
    if (words[index] === "--") {
      for (; index < words.length; index += 1) kept.push(index);
      break;
    }
    if (words[index] === "--cwd") index += 1;
    else if (!words[index]?.startsWith("--cwd=")) kept.push(index);
  }
  return kept;
};

/** A `--cwd` value the CLI accepts (main.ts parseGlobals): present, and no flag. */
const cwdValue = (value: string | undefined): string | null =>
  value && !value.startsWith("--") ? value : null;

/** The last leading `--cwd` value, which the CLI runs in; undefined when one has no value. */
const cwdOf = (globals: readonly string[]): string | null | undefined => {
  let cwd: string | null = null;
  for (let index = 0; index < globals.length; index += 1) {
    const word = globals[index] ?? "";
    if (word !== "--cwd" && !word.startsWith("--cwd=")) {
      if (word === "--session") index += 1;
      continue;
    }
    cwd = cwdValue(word === "--cwd" ? globals[++index] : word.slice("--cwd=".length));
    if (cwd === null) return undefined;
  }
  return cwd;
};

/**
 * The verb's words as the CLI's router hands them on: every `--cwd <dir>` or
 * `--cwd=<dir>` before `--` taken out, wherever it stands, the last one (after
 * the leading `cwd`) being where the call runs. Undefined when one has no
 * value: the CLI refuses that call, so nothing is asked on it.
 */
const withoutCwd = (
  call: readonly string[],
  cwd: string | null,
): { words: string[]; cwd: string | null } | undefined => {
  const words: string[] = [];
  let last = cwd;
  for (let index = 0; index < call.length; index += 1) {
    const word = call[index] ?? "";
    if (word === "--") {
      words.push(...call.slice(index));
      break;
    }
    if (word !== "--cwd" && !word.startsWith("--cwd=")) {
      words.push(word);
      continue;
    }
    last = cwdValue(word === "--cwd" ? call[++index] : word.slice("--cwd=".length));
    if (last === null) return undefined;
  }
  return { words, cwd: last };
};

/** Where a plain call runs: its `--cwd` against the host's cwd. */
export const inlineCallCwd = (call: { cwd: string | null }, base: string): string =>
  call.cwd ? path.resolve(base, call.cwd) : base;

/** `tail`/`head` with only a line or byte count. */
const isReadFilter = (segment: Segment): boolean =>
  (segment.words[0] === "tail" || segment.words[0] === "head") &&
  segment.words.slice(1).every((word) => /^(?:-[nc]|-[nc]?\d+|\+?\d+)$/u.test(word)) &&
  !segment.redirects.length &&
  !segment.subs?.length &&
  !segment.stdin?.length &&
  !segment.inputs?.length &&
  !segment.expands?.length &&
  !segment.group &&
  !segment.unanalyzable;

/** The segments after the first are one pipeline of read-only filters fed by it. */
const onlyFiltersAfter = (segments: readonly Segment[]): boolean =>
  segments[0]?.pipe === true &&
  segments
    .slice(1)
    .every(
      (segment, index, rest) =>
        isReadFilter(segment) && (index === rest.length - 1 ? !segment.pipe : segment.pipe),
    );

/**
 * A control, format or line-separator character: in a word an agent or a
 * person reads (a fix, an unblock, an ask), it could split the line or
 * disguise the path.
 */
export const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Whitespace bash keeps inside a word (NBSP, \r, \f, \v, U+2028, U+3000…) that the tokenizer splits on. */
const ODD_SPACE = /[^\S \t\n]/u;

/** The placeholder a fix names where the shell, not the text, decides the directory. */
const DIR = "<dir>";

/**
 * A `--cwd` or `cd` directory word the text alone fixes: no expansion the
 * tokenizer saw, no tilde (`~`, `~user`, expanded by the shell but kept by the
 * tokenizer), no zsh `=cmd`, no unsafe character.
 */
const literalDir = (word: string, expanded: boolean): boolean =>
  !expanded && !/^[~=]/u.test(word) && !UNSAFE_TEXT.test(word);

/**
 * The indexes of the `--cwd` values among `words[from..]`, up to `--` (a
 * `--session` value skipped before the verb at `verb`): the last is where the
 * CLI runs.
 */
const cwdIndexes = (words: readonly string[], from: number, verb: number): number[] => {
  const found: number[] = [];
  for (let index = from; index < words.length && words[index] !== "--"; index += 1) {
    if (words[index] === "--session" && index < verb) index += 1;
    else if (words[index] === "--cwd") found.push(++index);
    else if (words[index]?.startsWith("--cwd=")) found.push(index);
  }
  return found;
};

/**
 * The directory the segments before the call's leave it in: null when there
 * are none, a single `cd <dir>` (`&&` or `;`) its dir (DIR when the shell
 * decides it), and undefined for anything else (the call's cwd is unknown:
 * after `cd x || …`, `cd x && make;` or a backgrounded `cd x &`).
 */
const leadingCd = (before: readonly Segment[], command: string): string | null | undefined => {
  if (!before.length) return null;
  const [cd] = before;
  if (before.length !== 1 || cd?.words[0] !== "cd" || cd.words.length !== 2) return undefined;
  if (cd.pipe || cd.conditional || command.includes("||")) return undefined;
  const dir = cd.words[1] ?? "";
  const clean = !cd.redirects.length && !cd.subs?.length && !dir.startsWith("-");
  // One certain word (#1020): an unquoted brace (`cd {a..b}`) or a glob is not.
  const written = writtenWord(command, cd, 1);
  const certain = written !== null && certainDir(written, dir);
  return clean && certain && literalDir(dir, Boolean(cd.expands?.length)) ? dir : DIR;
};

/**
 * The `--cwd` a fix names (#1019, YouTrack writes #1020): where the call
 * would run, never a relative directory that lands elsewhere from the host's
 * shell; DIR when the shell decides it; null for none (the host's cwd).
 */
const fixDir = (
  cwd: string | null,
  literal: boolean,
  cd: string | null | undefined,
  dialect: ShellDialect,
) => {
  if (cwd === null) return cd ?? null;
  if (!literal) return DIR;
  // Join as the shell that runs the fix does: a POSIX shell (Git Bash on Windows too) takes `/`.
  const paths = dialect === "powershell" ? path.win32 : path.posix;
  if (paths.isAbsolute(cwd) || path.isAbsolute(cwd) || cd === null) return cwd;
  return cd === undefined || cd === DIR ? DIR : paths.join(cd, cwd);
};

/** The fix for a release notes approval the host cannot read word for word (odd spacing, an unsafe character). */
const OPAQUE_RELEASE_FIX = `workit release --cwd ${DIR} notes approve <version>`;
/** A sub-verb word the unblock may move `--cwd` after: a bare lowercase verb. */
const SUB_VERB = /^[a-z][a-z-]*$/u;
const OPAQUE_RELEASE_FIRST = `workit release notes approve --cwd ${DIR} <version>`;

/**
 * The inline-asked Workit call `command` runs, or null when it runs none.
 * `wrapped`: the command is a shell's script word, so even a plain call in it
 * is read as one inside something else.
 */
export const inlineCallIn = (
  command: string,
  dialect: ShellDialect = "posix",
  wrapped = false,
): InlineCall | null => {
  if (!/\bworkit\b/u.test(command)) return null;
  const segments = segmentsOf(command, dialect, { spans: true });
  for (const [position, segment] of segments.entries()) {
    if (segment.unanalyzable) continue;
    const { words } = segment;
    // A shell's script word (`bash -c '…'`): never plain; a plain call in it is the fix.
    if ((words[0] ?? "").endsWith("sh"))
      for (const word of words.slice(1)) {
        const inner = /\s/u.test(word) ? inlineCallIn(word, dialect) : null;
        const own = inner?.plain ? inlineCallIn(word, dialect, true) : null;
        if (inner?.plain) {
          const first = own?.plain === false ? own.first : word.trim();
          return { plain: false, fix: word.trim(), first, words: inner.words };
        }
        if (inner) return inner;
      }
    const start = words.findIndex(isWorkitWord);
    if (start < 0) continue;
    const at = verbIndex(words, start + 1);
    const leading = cwdOf(words.slice(start + 1, at));
    const verb = leading === undefined ? undefined : withoutCwd(words.slice(at), leading);
    if (!verb || !asked(verb.words)) continue;
    const call = verb.words;
    const release = isReleaseNotesCall(call);
    // A release notes approval binds a checkout: the host asks only when the
    // text alone says which, word for word as bash splits it.
    if (release && (ODD_SPACE.test(command) || words.some((word) => UNSAFE_TEXT.test(word))))
      return { plain: false, fix: OPAQUE_RELEASE_FIX, first: OPAQUE_RELEASE_FIRST, words: call };
    const cwds = cwdIndexes(words, start + 1, at);
    const literal = (index: number) =>
      literalDir(
        (words[index] ?? "").replace(/^--cwd=/u, ""),
        segment.expands?.includes(index) ?? false,
      );
    const plain =
      !wrapped &&
      (segments.length === 1 || (position === 0 && onlyFiltersAfter(segments))) &&
      start === 0 &&
      words[0] === "workit" &&
      cwds.every(literal) &&
      !segment.redirects.length &&
      !segment.subs?.length &&
      !segment.stdin?.length &&
      !segment.expands?.length &&
      !segment.group;
    if (plain) return { plain: true, words: routed(call, words.slice(1, at)), cwd: verb.cwd };
    // The fix runs where the call would: its `--cwd` right after the verb, the
    // spelling the cwd rewrite teaches and this reader asks on. A directory the
    // shell decides (`$D`, `~/repo`) is no literal the host can ask on: the
    // agent spells it out. A release notes approval's leading `cd <dir>` is its
    // directory, and a relative `--cwd` after it resolves against that dir.
    const last = cwds.at(-1);
    const lastLiteral = last === undefined || literal(last);
    // A leading `cd <dir>` is where the call runs, for a YouTrack write's relative --file too.
    const before = segments.slice(0, position);
    const cd = leadingCd(before, command);
    const set = namesSet(before);
    const expanding = new Set(segment.expands ?? []);
    // Each word as written (#1020); a name the command itself set is unset in a call of its own.
    const texts: (string | null)[] = [];
    let prev: [number, number] | undefined;
    for (const index of keptIndexes(words, at)) {
      const span = segment.spans?.[index];
      if (span && span === prev) continue;
      prev = span;
      const local = expanding.has(index)
        ? [...(words[index] ?? "").matchAll(/\$\{?(\w+)/gu)].find((match) =>
            set.has(match[1] ?? ""),
          )
        : undefined;
      texts.push(local ? `<path of $${local[1]}>` : writtenWord(command, segment, index));
    }
    const file = producedFile(command, before, words) ?? undefined;
    const done = (fix: string, first = fix): InlineCall => ({
      plain: false,
      fix,
      first,
      words: call,
      ...(file && { file }),
    });
    if (texts.includes(null)) {
      // A word no fix can carry (a control character, a line continuation): the agent spells it.
      const verbs = call.slice(0, 2).join(" ");
      const opaque = `workit ${verbs} <its other words as you wrote them>`;
      return release ? done(OPAQUE_RELEASE_FIX, OPAQUE_RELEASE_FIRST) : done(opaque);
    }
    const [head = "", ...rest] = texts as string[];
    // After a literal cd, a word not plainly the same from any directory (`$…`, a glob,
    // `<(…)`, `~+`), its `--cwd` included, keeps the cd and the call's words as written.
    const cwdTexts = cwds.map((index) => writtenWord(command, segment, index));
    const uncertain =
      !rest.every((text) => cwdIndependent(text)) ||
      cwdTexts.some((text) => text === null || !cwdIndependent(text.replace(/^--cwd=/u, "")));
    // An earlier cd the fix cannot carry (`cd r && make; workit …`) leaves the directory to the agent.
    const cdLost =
      cd === undefined && !command.includes("||") && before.some((step) => step.words[0] === "cd");
    const cwd = cdLost && verb.cwd === null ? DIR : fixDir(verb.cwd, lastLiteral, cd, dialect);
    const where = cwd === null ? [] : ["--cwd", cwd === DIR ? DIR : quote(cwd, dialect)];
    // The unblock (#1013): one call, the verb and its sub-verb words before `--cwd`, only when
    // those words are plain literals (a brace, `--` or quote would move --cwd into the operands).
    const subs = release ? 3 : 2;
    const subWords = texts.slice(1, subs) as string[];
    const literalSubs = subWords.length === subs - 1 && subWords.every((w) => SUB_VERB.test(w));
    const first = literalSubs
      ? ["workit", ...texts.slice(0, subs), ...where, ...texts.slice(subs)].join(" ")
      : ["workit", head, ...where, ...rest].join(" ");
    // Words that read the cwd keep the cd as written (#1020): --cwd would change what they mean.
    if (cd && cd !== DIR && uncertain) {
      const dir = before[0] ? writtenWord(command, before[0], 1) : null;
      const all = writtenWords(
        command,
        segment,
        Array.from({ length: words.length - start - 1 }, (_, n) => start + 1 + n),
      );
      if (dir !== null && all) return done(`cd ${dir} && workit ${all.join(" ")}`);
    }
    return done(["workit", head, ...where, ...rest].join(" "), first);
  }
  return null;
};

/**
 * The ask for a plain call's words, or null when nothing asks: the verb
 * refuses the call itself (no draft to show), `youtrack.writes: auto`
 * keeps the WORKIT_YT_WRITE gate instead, or `unreportedChecks: allow`
 * pre-authorized the merge override.
 */
export const inlineAskFor = (words: readonly string[], cwd: string): InlineAsk | null => {
  if (isReleaseNotesCall(words)) return releaseNotesAskAt(words.slice(3), cwd);
  // Pre-authorized (`unreportedChecks: allow`): the merge takes it without asking.
  if (isUnreportedMergeCall(words))
    return unreportedChecksMode(cwd) === "allow" ? null : unreportedMergeAsk(words.slice(2), cwd);
  if (!asked(words) || youTrackWritesMode(cwd) === "auto") return null;
  return isSessionsLogCall(words)
    ? sessionsTimeAsk(words.slice(1))
    : youTrackAsk(words.slice(1), cwd);
};

/** Text one code span shows as is: no backtick, no control character but a newline (#1020). */
const showable = (text: string): boolean => !/`|[\p{Cf}\p{Zl}\p{Zp}]|[^\P{Cc}\n]/u.test(text);

/**
 * The deny reason for an inline-asked call inside something else: the fix in
 * one code span (a multi-line argument kept whole), or its words as written
 * when no code span shows it safely. `file`: an earlier step writes it, so
 * that step runs first; only the file is named, never the step as a command.
 * A fix the shell still expands (`$F`, a glob, a cd) is no call the host can
 * ask on: the agent spells those words out.
 */
export const inlineCallDeny = (fix: string, file?: string): string => {
  const call = showable(fix) ? `\`${fix}\`` : "the call, its words as you wrote them,";
  const run = `${call} as its own call so the host can ask the user.`;
  const first = file
    ? `An earlier step in this command writes ${showable(file) && !file.includes("\n") ? `\`${file}\`` : "the file the call reads"}; run that step as its own call first, then run ${run}`
    : `Run ${run}`;
  const segments = segmentsOf(fix.replace(/<[^>\n]*>/gu, "x"));
  // A bare `~+`, `~-` or `~user` word expands too, though the tokenizer keeps it.
  const expands =
    segments.length > 1 ||
    segments.some((segment) => segment.expands?.length || segment.subs?.length) ||
    /(?:^|\s)~[^/\s]/u.test(fix);
  return expands
    ? `${first} Spell out each word the shell would expand ($…, a glob, a cd): the host asks only on a call its text fixes.`
    : first;
};
