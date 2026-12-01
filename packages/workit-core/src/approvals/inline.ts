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
import { cwdRewrite } from "../hooks/cwd-normalize";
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
  /** The call inside something else: the plain command to run instead, and the verb's words. */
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

const quote = (word: string): string =>
  /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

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

/** The directory a `cd <literal dir> && workit …` call runs in, as its `--cwd` rewrite names it. */
const cdCwd = (command: string, dialect: ShellDialect): string | null => {
  const rewritten = cwdRewrite(command);
  const call = rewritten === null ? null : inlineCallIn(rewritten, dialect);
  return call?.plain ? call.cwd : null;
};

/** The inline-asked Workit call `command` runs, or null when it runs none. */
export const inlineCallIn = (
  command: string,
  dialect: ShellDialect = "posix",
): InlineCall | null => {
  if (!/\bworkit\b/u.test(command)) return null;
  const segments = segmentsOf(command, dialect);
  for (const segment of segments) {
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
    const plain =
      (segments.length === 1 || (segment === segments[0] && onlyFiltersAfter(segments))) &&
      start === 0 &&
      words[0] === "workit" &&
      !segment.redirects.length &&
      !segment.subs?.length &&
      !segment.stdin?.length &&
      !segment.expands?.length &&
      !segment.group;
    if (plain) return { plain: true, words: routed(call, words.slice(1, at)), cwd: verb.cwd };
    // The fix runs where the call would: its `--cwd` right after the verb, the
    // spelling the cwd rewrite teaches and this reader asks on. A directory the
    // shell expands is no literal the host can ask on: the agent spells it out.
    // A leading `cd <literal dir> &&` is a release notes approval's directory (cwdRewrite).
    const cd = verb.cwd === null && isReleaseNotesCall(call) ? cdCwd(command, dialect) : null;
    const cwd = verb.cwd ?? cd;
    const [name = "", ...rest] = call;
    const expanded = segment.expands?.some((index) => words[index] === verb.cwd) ?? false;
    const dir = expanded ? "<dir>" : quote(cwd ?? "");
    const head = cwd === null ? [] : [quote(name), "--cwd", dir];
    const tail = (cwd === null ? call : rest).map(quote);
    return { plain: false, fix: ["workit", ...head, ...tail].join(" "), words: call };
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
export const inlineCallDeny = (fix: string): string =>
  `Run \`${fix}\` as its own call so the host can ask the user.`;
