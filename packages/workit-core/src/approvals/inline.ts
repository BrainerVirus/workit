// The calls a host asks about on the action itself (#864, decisions
// mwf752f2 and mwf752sv): one prompt on the call, showing its full text, and
// a yes runs it in that same call: the `workit youtrack` writes and
// `workit release notes approve <v>`.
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
import path from "node:path";
import { youTrackWritesMode } from "../autonomy";
import { retryWord } from "../hooks/cwd-normalize";
import { segmentsOf, type Segment, type ShellDialect } from "../hooks/shell-words";
import { isWorkitWord, verbIndex } from "./call";
import { isReleaseNotesApprove, releaseNotesAskAt } from "./release-notes-ask";
import type { ApprovalKind } from "./store";
import { isYouTrackWriteVerb, youTrackAsk } from "./youtrack-ask";

export type InlineCall =
  /**
   * Exactly `workit [globals] <verb> …`: the words the verb's router passes
   * on (a leading `--json` moved after the verb, as the CLI does), and the
   * leading `--cwd` the CLI runs in.
   */
  | { plain: true; words: string[]; cwd: string | null }
  /**
   * The call inside something else: the plain command to run instead, and the
   * verb's words. When an earlier step writes a file the call reads, `fix` is
   * two lines: that step first, then the call (#1020).
   */
  | { plain: false; fix: string; words: string[] };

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

/** Whether `words` (past `workit`) is a call asked on itself. */
const asked = (words: readonly string[]): boolean =>
  (words[0] === "youtrack" && isYouTrackWriteVerb(words[1])) || isReleaseNotesCall(words);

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
 * A word the shell expands (`$F`, `"$D/x.md"`) as a fix spells it (#1020):
 * double-quoted so it still expands, never a single-quoted literal; a name the
 * command itself set (`F=…; … $F`) is unset in a call of its own, so its
 * value is named instead.
 */
const spellExpanded = (word: string, dialect: ShellDialect, set: ReadonlySet<string>): string => {
  const names = [...word.matchAll(/\$\{?(\w+)/gu)].map((match) => match[1] ?? "");
  const local = names.find((name) => set.has(name));
  if (local) return `<path of $${local}>`;
  if (dialect === "posix") return retryWord(word, true) ?? `<value of ${word}>`;
  return /["`]/u.test(word) ? `<value of ${word}>` : `"${word}"`;
};

/** The names segments set for later ones: `NAME=…` alone, or after export/declare/local/readonly. */
const namesSet = (segments: readonly Segment[]): Set<string> => {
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

/**
 * The earlier step that writes a file the call names (a `>` redirect or a
 * `tee` operand), shortened to show which step it is, or null (#1020).
 */
const producerOf = (before: readonly Segment[], words: readonly string[]): string | null => {
  const named = (target: string) =>
    words.some((word) => word === target || word.endsWith(`=${target}`));
  for (const segment of before) {
    const tee = (segment.words[0] ?? "").split(/[\\/]/u).at(-1) === "tee";
    const target = [
      ...segment.redirects,
      ...(tee ? segment.words.slice(1).filter((word) => !word.startsWith("-")) : []),
    ].find(named);
    if (target === undefined) continue;
    const shown = tee ? segment.words.join(" ") : `${segment.words.join(" ")} > ${target}`;
    return `${shown.slice(0, 80)}${segment.stdin?.length ? " <<…" : ""}`;
  }
  return null;
};

/** `call` as the CLI's router hands it on: a leading `--json` goes after the verb, before any `--`. */
const routed = (call: string[], globals: readonly string[]): string[] => {
  if (!globals.includes("--json") || call.slice(1).includes("--json")) return call;
  const end = call.indexOf("--");
  return end < 0 ? [...call, "--json"] : [...call.slice(0, end), "--json", ...call.slice(end)];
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
 * after `cd x || …` or a backgrounded `cd x &` it is not the cd's).
 */
const leadingCd = (before: readonly Segment[], command: string): string | null | undefined => {
  if (!before.length) return null;
  const [cd] = before;
  if (before.length !== 1 || cd?.words[0] !== "cd" || cd.words.length !== 2) return undefined;
  if (cd.pipe || cd.conditional || command.includes("||")) return undefined;
  const dir = cd.words[1] ?? "";
  const clean = !cd.redirects.length && !cd.subs?.length && !dir.startsWith("-");
  return clean && literalDir(dir, Boolean(cd.expands?.length)) ? dir : DIR;
};

/**
 * The `--cwd` a fix names (#1019, YouTrack writes #1020): where the call
 * would run, never a relative directory that lands elsewhere from the host's
 * shell; DIR when the shell decides it; null for none (the host's cwd).
 */
const fixDir = (cwd: string | null, literal: boolean, cd: string | null | undefined) => {
  if (cwd === null) return cd ?? null;
  if (!literal) return DIR;
  if (path.isAbsolute(cwd) || cd === null) return cwd;
  return cd === undefined || cd === DIR ? DIR : path.join(cd, cwd);
};

/** The fix for a release notes approval the host cannot read word for word (odd spacing, an unsafe character). */
const OPAQUE_RELEASE_FIX = `workit release --cwd ${DIR} notes approve <version>`;

/** The inline-asked Workit call `command` runs, or null when it runs none. */
export const inlineCallIn = (
  command: string,
  dialect: ShellDialect = "posix",
): InlineCall | null => {
  if (!/\bworkit\b/u.test(command)) return null;
  const segments = segmentsOf(command, dialect);
  for (const [position, segment] of segments.entries()) {
    if (segment.unanalyzable) continue;
    const { words } = segment;
    // A shell's script word (`bash -c '…'`): never plain; a plain call in it is the fix.
    if ((words[0] ?? "").endsWith("sh"))
      for (const word of words.slice(1)) {
        const inner = /\s/u.test(word) ? inlineCallIn(word, dialect) : null;
        if (inner)
          return { plain: false, fix: inner.plain ? word.trim() : inner.fix, words: inner.words };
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
      return { plain: false, fix: OPAQUE_RELEASE_FIX, words: call };
    const cwds = cwdIndexes(words, start + 1, at);
    const literal = (index: number) =>
      literalDir(
        (words[index] ?? "").replace(/^--cwd=/u, ""),
        segment.expands?.includes(index) ?? false,
      );
    const plain =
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
    const cwd = fixDir(verb.cwd, lastLiteral, leadingCd(segments.slice(0, position), command));
    const [name = "", ...rest] = call;
    const before = segments.slice(0, position);
    const set = namesSet(before);
    const expanding = new Set((segment.expands ?? []).map((index) => words[index]));
    const quoted = (word: string) =>
      expanding.has(word) ? spellExpanded(word, dialect, set) : quote(word, dialect);
    const head = cwd === null ? [] : [quoted(name), "--cwd", cwd === DIR ? DIR : quoted(cwd)];
    const tail = (cwd === null ? call : rest).map(quoted);
    const fix = ["workit", ...head, ...tail].join(" ");
    // A file an earlier step writes is not there when the call runs alone: that step first.
    const producer = producerOf(before, words);
    return { plain: false, fix: producer ? `${producer}\n${fix}` : fix, words: call };
  }
  return null;
};

/**
 * The ask for a plain call's words, or null when nothing asks: the verb
 * refuses the call itself (no draft to show), or `youtrack.writes: auto`
 * keeps the WORKIT_YT_WRITE gate instead.
 */
export const inlineAskFor = (words: readonly string[], cwd: string): InlineAsk | null => {
  if (isReleaseNotesCall(words)) return releaseNotesAskAt(words.slice(3), cwd);
  return asked(words) && youTrackWritesMode(cwd) !== "auto"
    ? youTrackAsk(words.slice(1), cwd)
    : null;
};

/** The deny reason for an inline-asked call inside something else. */
export const inlineCallDeny = (fix: string): string => {
  const [first, call] = fix.split("\n");
  return call === undefined
    ? `Run \`${fix}\` as its own call so the host can ask the user.`
    : `\`${first}\` writes a file the call reads, and the call alone would not find it: run that step as its own call first, then \`${call}\` as its own call so the host can ask the user.`;
};
