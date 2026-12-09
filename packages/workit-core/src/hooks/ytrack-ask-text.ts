// A raw ytrack write as a host's own prompt shows it (#1149). On OpenCode a
// write no `workit youtrack` verb carries is asked in OpenCode's permission
// prompt, not handed to the user's terminal: the prompt shows the command
// with each `$(workit dir <kind>)` resolved to the directory it names (a
// Workit-known path, so the user reads where the file is), and the text of
// each file the write posts (`--body-file`, `--description-file`, `-F
// text=@<file>`), so the yes is given on what YouTrack receives.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { shownText } from "../approvals/store";
import { isRepoDirKind, repoDirPath } from "../core/repo-paths";
import { WORKIT_DIR_KINDS, workitDir } from "../core/workit-paths.mjs";
import { segmentsOf } from "./shell-words";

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

/** The files a ytrack write posts the text of, as written in `command`. */
const postedFiles = (command: string): string[] => {
  const files: string[] = [];
  for (const segment of segmentsOf(command, "posix")) {
    const { words } = segment;
    for (let at = 0; at < words.length; at++) {
      const word = words[at] ?? "";
      const flag = /^(--(?:body|description)-file)(?:=(.*))?$/u.exec(word);
      if (flag) {
        const value = flag[2] ?? words[++at];
        if (value && value !== "-" && !/[$`]/u.test(value)) files.push(value);
        continue;
      }
      const field = /^(?:-F|--field)$/u.test(word) ? words[at + 1] : /^-F(.+)$/u.exec(word)?.[1];
      const upload = field ? /^text=@(.+)$/u.exec(field)?.[1] : undefined;
      if (upload && upload !== "-" && !/[$`]/u.test(upload)) files.push(upload);
    }
  }
  return files;
};

/** One file's text for the prompt, or a line saying why it is not shown. */
const fileLines = (file: string, cwd: string): string[] => {
  const full = path.resolve(cwd, file);
  try {
    const stat = statSync(full);
    if (!stat.isFile()) return [`${file}: not a file`];
    if (stat.size > SHOWN_BYTES) return [`${file}: ${stat.size} bytes, too long to show here`];
    return [`${file} holds:`, ...shownText(readFileSync(full, "utf8"))];
  } catch {
    return [`${file}: no such file yet`];
  }
};

/**
 * The prompt text for a raw ytrack write the host asks on: `reason` (what the
 * guard says), the command as it runs once `workit dir` substitutions are
 * resolved, and the text of each file it posts.
 */
export const ytrackAskText = (cwd: string, command: string, reason: string): string => {
  const resolved = resolveWorkitDirs(command, cwd);
  const files = postedFiles(resolved);
  return [
    reason,
    ...(resolved === command ? [] : ["", "It runs as:", `    ${resolved}`]),
    ...(files.length ? ["", ...files.flatMap((file) => fileLines(file, cwd))] : []),
    "",
    "Yes runs this one call; No runs nothing.",
  ].join("\n");
};
