// A raw ytrack write as a host's own prompt shows it (#1149). On OpenCode a
// write no `workit youtrack` verb carries is asked in OpenCode's permission
// prompt, not handed to the user's terminal: the prompt shows the command
// with each `$(workit dir <kind>)` resolved to the directory it names (a
// Workit-known path, so the user reads where the file is), and the text of
// each file the write posts (`--body-file`, `--description-file`, `-F`,
// `--input`, `-F <key>=@<file>`), so the yes is given on what YouTrack receives; a write
// whose posted text the prompt cannot show is refused naming the plain call.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { shownText } from "../approvals/store";
import { isRepoDirKind, repoDirPath } from "../core/repo-paths";
import { WORKIT_DIR_KINDS, workitDir } from "../core/workit-paths.mjs";
import { type Segment, segmentsOf } from "./shell-words";

/** `$(workit dir <kind>)` or `` `workit dir <kind>` ``, with nothing else in the substitution. */
const WORKIT_DIR = /\$\(\s*workit\s+dir\s+([a-z]+)\s*\)|`\s*workit\s+dir\s+([a-z]+)\s*`/gu;

/** Files larger than this are named, not shown. */
const SHOWN_BYTES = 64 * 1024;

/** The directory `workit dir <kind>` prints for `cwd`, or null; never created here. */
const dirOf = (kind: string, cwd: string): string | null => {
  if (isRepoDirKind(kind)) {
    const dir = repoDirPath(kind, cwd);
    return dir instanceof Error ? null : dir;
  }
  return WORKIT_DIR_KINDS.includes(kind)
    ? workitDir(kind as "config" | "state" | "data" | "cache" | "runtime")
    : null;
};

/** `command` with each `$(workit dir <kind>)` replaced by the directory it prints from `cwd`. */
export const resolveWorkitDirs = (command: string, cwd: string): string =>
  command.replace(WORKIT_DIR, (whole, a?: string, b?: string) => dirOf(a ?? b ?? "", cwd) ?? whole);

/** A file value whose text the prompt cannot show: stdin, or one the shell expands. */
const UNSHOWABLE = /^-$|[$`*?[]/u;

/** A flag whose value is a file ytrack posts: `--input` (api) or any `--<what>-file`. */
const FILE_FLAG = /^(--input|--[a-z][\w-]*-file)(?:=(.*))?$/u;

/**
 * The files a ytrack write posts the text of, as written in `segments`:
 * `--input`, `--body-file`, `--description-file` (any `--<what>-file`), and
 * `-F`/`--field`, which on `ytrack api` reads `key=@file` into any key and
 * elsewhere (`issue create`, `issue comment add|update`) is the short form of
 * the file flag itself. A flag with no value counts as stdin.
 */
const postedFiles = (segments: readonly Segment[]): string[] => {
  const files: string[] = [];
  for (const { words } of segments) {
    const api = words.includes("api");
    for (let at = 0; at < words.length; at++) {
      const word = words[at] ?? "";
      const flag = FILE_FLAG.exec(word);
      if (flag) {
        files.push(flag[2] ?? words[++at] ?? "-");
        continue;
      }
      let value: string | undefined;
      if (word === "-F" || word === "--field") value = words[++at] ?? "-";
      else if (word.startsWith("--field=")) value = word.slice("--field=".length);
      else if (/^-F./u.test(word)) value = word.slice(2);
      if (value === undefined) continue;
      const upload = /^[^=]*=@(.*)$/u.exec(value)?.[1];
      if (upload !== undefined) files.push(upload);
      else if (!api) files.push(value);
    }
  }
  return files;
};

/** One file's text for the prompt, or why the prompt cannot show it. */
const fileLines = (file: string, cwd: string): { lines: string[] } | { why: string } => {
  if (UNSHOWABLE.test(file)) return { why: `${file} is not a file the prompt can read` };
  const full = path.resolve(cwd, file);
  try {
    const stat = statSync(full);
    if (!stat.isFile()) return { why: `${file} is not a file` };
    if (stat.size > SHOWN_BYTES) return { why: `${file} is ${stat.size} bytes, too long to show` };
    return { lines: [`${file} holds:`, ...shownText(readFileSync(full, "utf8"))] };
  } catch {
    return { why: `${file} does not exist yet` };
  }
};

/** A raw ytrack write as OpenCode asks on it, or why it cannot be asked. */
export type YtrackAsk = { kind: "ask"; text: string } | { kind: "deny"; reason: string };

/** The way forward a refused ask names: the file first, then the call alone. */
const PLAIN_CALL =
  "Write the text to a file in its own call first, then run the ytrack call alone (no `&&`, `;`, `|`, redirect or substitution but `$(workit dir <kind>)`), with `--body-file <file>`: OpenCode then asks showing the text it posts.";

/**
 * The prompt for a raw ytrack write the host asks on (#1149), so the yes is
 * given on what YouTrack receives: `reason` (what the guard says), the whole
 * command as it runs once `workit dir` substitutions are resolved, and the
 * text of each file it posts. Refused instead when the prompt could not show
 * that text: a substitution other than `workit dir` (its output is not
 * known), a posted file that is stdin, expanded, missing or too long, or a
 * posted file in a chain, pipe or redirect (an earlier part could write it).
 * L: the file is read when OpenCode asks; a change between the ask and the
 * run (another tool call in the same turn) is not caught.
 */
export const ytrackAsk = (cwd: string, command: string, reason: string): YtrackAsk => {
  const resolved = resolveWorkitDirs(command, cwd);
  const segments = segmentsOf(resolved, "posix");
  const refuse = (why: string): YtrackAsk => ({
    kind: "deny",
    reason: `OpenCode cannot show what this ytrack write posts: ${why}. ${PLAIN_CALL}`,
  });
  if (segments.some((segment) => segment.unanalyzable))
    return refuse("the command could not be read");
  if (segments.some((segment) => segment.subs?.length))
    return refuse("a substitution produces part of it");
  const files = postedFiles(segments);
  const plain =
    segments.length === 1 &&
    !segments[0]?.redirects.length &&
    !segments[0]?.stdin?.length &&
    !segments[0]?.inputs?.length;
  if (files.length && !plain) return refuse("it posts a file from a chain, pipe or redirect");
  const shown: string[] = [];
  for (const file of files) {
    const read = fileLines(file, cwd);
    if ("why" in read) return refuse(read.why);
    shown.push(...read.lines);
  }
  return {
    kind: "ask",
    text: [
      reason,
      "",
      "It runs as:",
      `    ${resolved}`,
      ...(shown.length ? ["", ...shown] : []),
      "",
      "Yes runs this one call; No runs nothing.",
    ].join("\n"),
  };
};
