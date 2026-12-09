// A raw ytrack write as a host's own prompt shows it (#1149). On OpenCode a
// write no `workit youtrack` verb carries is asked in OpenCode's permission
// prompt, not handed to the user's terminal, and only when the prompt can
// show all it posts: one plain `ytrack` call, read against ytrack's own
// option table, with each `$(workit dir <kind>)` resolved to the directory it
// names, the text of each file it posts and each attachment by name and size.
// Anything the prompt cannot read in full is refused naming the plain call:
// the allowlist fails closed, so a spelling it does not know is never asked.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isRepoDirKind, repoDirPath } from "../core/repo-paths";
import { WORKIT_DIR_KINDS, workitDir } from "../core/workit-paths.mjs";
import { segmentsOf } from "./shell-words";

/** `$(workit dir <kind>)` or `` `workit dir <kind>` ``, with nothing else in the substitution. */
const WORKIT_DIR = /\$\(\s*workit\s+dir\s+([a-z]+)\s*\)|`\s*workit\s+dir\s+([a-z]+)\s*`/gu;

/** A posted file larger than this is refused: the prompt shows every line of what it posts. */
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

/**
 * A character a terminal acts on instead of showing: a C0 control but tab and
 * newline (a CR only before a newline), DEL, a C1 control, or a line or
 * paragraph separator. Text holding one could overdraw what the prompt shows.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]|\r(?!\n)/u;

/** A file value whose text the prompt cannot show: stdin, or a `~` path the shell expands. */
const UNSHOWABLE = /^-$|^~/u;

/**
 * ytrack's options that take a value, as `ytrack issue|work-item|api … --help`
 * lists them (ytrack 0.8.0). An option in neither set is refused, so a new
 * ytrack option fails toward refusal until it is added here. `-c` is left out:
 * it takes a value on one subcommand (`--comment`) and none on another
 * (`--comments`), so only its long forms are read.
 */
const TAKES: ReadonlySet<string> = new Set(
  (
    "--host --body -b --body-file --description -d --description-file --summary -s --project -p " +
    "--assignee -a --author --field -f --raw-field -F --tag --add-tag --remove-tag --comment " +
    "--duration --text --date --type --attach --input --fields --header -H --method -X --json " +
    "--jq -q --query --template -t --limit -L --state --category --since --until --sort " +
    "--comments-limit --dir -o"
  ).split(" "),
);
/** ytrack's options that take no value. `--editor`/`-e` (text typed in an editor) is left out. */
const BARE: ReadonlySet<string> = new Set(
  (
    "--debug --no-color --yes -y --silent --meeting --include -i --paginate --slurp --dry-run -n " +
    "--assist --query-assist --all --list --list-types --clobber --comments"
  ).split(" "),
);
/** The options ytrack reads before its subcommand. */
const GLOBAL_TAKES = new Set(["--host"]);
const GLOBAL_BARE = new Set(["--debug", "--no-color"]);
/** The ytrack groups whose writes the guard asks on. */
const GROUPS = new Set(["issue", "work-item", "workitem", "api"]);

/** What a ytrack call posts: files whose text it sends, and files it attaches. */
type Posted = { text: string[]; attached: string[] };

/**
 * What `args` (the words after `ytrack`) post, read against the option table,
 * or why the prompt cannot read them: an option outside the table, a glued
 * short option (`-Ffile`, `-XPOST`, `-F=…`) or cluster, an option before the
 * subcommand that is not global (cobra would take the next word as its value
 * and run a different subcommand), or a group the guard does not ask on.
 */
const postedBy = (args: readonly string[]): Posted | { why: string } => {
  let at = 0;
  for (; at < args.length && (args[at] ?? "").startsWith("-"); at++) {
    const word = args[at] ?? "";
    if (GLOBAL_BARE.has(word) || word.startsWith("--host=")) continue;
    if (GLOBAL_TAKES.has(word) && at + 1 < args.length) {
      at++;
      continue;
    }
    return { why: `\`${word}\` comes before the subcommand` };
  }
  const group = args[at] ?? "";
  if (!GROUPS.has(group)) return { why: `\`ytrack ${group}\` is not a call the prompt can read` };
  const api = group === "api";
  if (!api && (args[at + 1] ?? "-").startsWith("-"))
    return { why: `\`${args[at + 1] ?? ""}\` comes before the subcommand` };
  const posted: Posted = { text: [], attached: [] };
  const operands: string[] = [];
  for (at++; at < args.length; at++) {
    const word = args[at] ?? "";
    if (word === "--") {
      operands.push(...args.slice(at + 1));
      break;
    }
    if (!word.startsWith("-") || word === "-") {
      operands.push(word);
      continue;
    }
    const eq = word.startsWith("--") ? word.indexOf("=") : -1;
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (BARE.has(flag) && eq < 0) continue;
    if (!TAKES.has(flag))
      return {
        why: `\`${word}\` is not an option the prompt can read (one option per word, as \`-F <file>\` or \`-X POST\`; never \`--editor\`)`,
      };
    const value = eq > 0 ? word.slice(eq + 1) : args[++at];
    if (value === undefined) return { why: `\`${flag}\` has no value` };
    if (["--body-file", "--description-file", "--input"].includes(flag) || (flag === "-F" && !api))
      posted.text.push(value);
    else if (flag === "--attach") posted.attached.push(value);
    else if (api && (flag === "-F" || flag === "--field")) {
      const upload = /^[^=]*=@(.*)$/su.exec(value)?.[1];
      if (upload !== undefined) posted.text.push(upload);
    }
  }
  // `ytrack issue attach <id|url> <file>…` uploads each file.
  if (!api && operands[0] === "attach") posted.attached.push(...operands.slice(2));
  return posted;
};

/** One file's text for the prompt, or why the prompt cannot show it. */
const fileLines = (file: string, cwd: string): { lines: string[] } | { why: string } => {
  if (UNSHOWABLE.test(file)) return { why: `${file} is not a file the prompt can read` };
  const full = path.resolve(cwd, file);
  try {
    const stat = statSync(full);
    if (!stat.isFile()) return { why: `${file} is not a file` };
    if (stat.size > SHOWN_BYTES) return { why: `${file} is ${stat.size} bytes, too long to show` };
    // Every line, never cut at shownText's 60: the yes covers all that posts.
    const body = readFileSync(full, "utf8");
    if (CONTROL.test(body))
      return { why: `${file} holds control characters the prompt cannot show` };
    const text = body.replace(/\r?\n$/u, "").split(/\r?\n/u);
    return { lines: [`${file} holds:`, ...text.map((line) => `    ${line}`)] };
  } catch {
    return { why: `${file} does not exist yet` };
  }
};

/** One attachment for the prompt, by name and size, or why it cannot be shown. */
const attachLine = (file: string, cwd: string): { lines: string[] } | { why: string } => {
  if (UNSHOWABLE.test(file)) return { why: `${file} is not a file the prompt can read` };
  try {
    const stat = statSync(path.resolve(cwd, file));
    if (!stat.isFile()) return { why: `${file} is not a file` };
    return { lines: [`attaches ${file} (${stat.size} bytes)`] };
  } catch {
    return { why: `${file} does not exist yet` };
  }
};

/** A raw ytrack write as OpenCode asks on it, or why it cannot be asked. */
export type YtrackAsk = { kind: "ask"; text: string } | { kind: "deny"; reason: string };

/** The way forward a refused ask names: the file first, then the call alone. */
const PLAIN_CALL =
  "Write any text to a file in its own call first, then run the ytrack call alone: one plain `ytrack …` command (no `&&`, `;`, `|`, redirect, wrapper, variable, or substitution but `$(workit dir <kind>)`), each option as its own word (`--body-file <file>`, `-X POST`). OpenCode then asks showing what it posts.";

/** `/ytrack` or `ytrack` as the command word. */
const isYtrack = (word: string): boolean => /(?:^|[\\/])ytrack$/u.test(word);

/**
 * The prompt for a raw ytrack write the host asks on (#1149), so the yes is
 * given on what YouTrack receives: `reason` (what the guard says), the whole
 * command as it runs once `workit dir` substitutions are resolved, the text
 * of each file it posts and each attachment by name and size. Refused unless
 * it is one plain `ytrack` call the option table reads in full: no chain,
 * pipe, redirect, wrapper, env prefix, word the shell expands, substitution
 * but a `$(workit dir <kind>)` the shell runs, option outside the table,
 * stdin, or posted file that is missing or over 64 KB.
 * L: the file is read when OpenCode asks; a change between the ask and the
 * run (another tool call in the same turn) is not caught.
 */
export const ytrackAsk = (cwd: string, command: string, reason: string): YtrackAsk => {
  const refuse = (why: string): YtrackAsk => ({
    kind: "deny",
    reason: `OpenCode cannot show what this ytrack write posts: ${why}. ${PLAIN_CALL}`,
  });
  if (CONTROL.test(command)) return refuse("it holds control characters the prompt cannot show");
  const original = segmentsOf(command, "posix");
  if (original.some((segment) => segment.unanalyzable))
    return refuse("the command could not be read");
  // The regex also matches inside single quotes, where YouTrack would get the literal text.
  const runs = original.reduce((sum, segment) => sum + (segment.subs?.length ?? 0), 0);
  if (runs !== [...command.matchAll(WORKIT_DIR)].length)
    return refuse("a `$(workit dir …)` the shell does not run, or another substitution, is in it");
  const resolved = resolveWorkitDirs(command, cwd);
  const segments = segmentsOf(resolved, "posix");
  if (segments.some((segment) => segment.unanalyzable || segment.subs?.length))
    return refuse("a substitution produces part of it");
  const [segment] = segments;
  if (
    segments.length !== 1 ||
    !segment ||
    segment.group ||
    segment.redirects.length ||
    segment.stdin?.length ||
    segment.inputs?.length
  )
    return refuse("it is in a chain, pipe or redirect");
  const first = segment.words[0] ?? "";
  if (!isYtrack(first))
    return refuse(`ytrack is not the first word (\`${first}\`); name a host with \`--host\``);
  const expanded = segment.expands?.[0];
  if (expanded !== undefined)
    return refuse(`the shell expands \`${segment.words[expanded] ?? ""}\` when it runs`);
  const posted = postedBy(segment.words.slice(1));
  if ("why" in posted) return refuse(posted.why);
  const shown: string[] = [];
  for (const read of [
    ...posted.text.map((file) => fileLines(file, cwd)),
    ...posted.attached.map((file) => attachLine(file, cwd)),
  ]) {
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
