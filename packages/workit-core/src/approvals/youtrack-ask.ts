// What a `workit youtrack` write asks on the action itself (#864): the host
// hook (Claude Code PreToolUse) and the verb compute it from
// the same words and files, so the yes the hook records binds to exactly the
// text the person read. No network and no config read: the hook stays cheap.
//
// The words are read like the verb's parseFlags (workit-cli forge-common):
// `--json` is skipped, `--name=value` and `--name value` are one value, `--`
// ends the options. The hashes cover the words themselves and the bytes of
// every file they name, so a parse difference can only change what is shown,
// never what the yes covers.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { canonicalJson } from "../core/task-contract";
import {
  commentDraftTarget,
  draftWasShown,
  newIssueDraftTarget,
  timeDraftTarget,
} from "../core/youtrack-drafts";
import { isIssueId } from "../core/youtrack-id";
import { shownText } from "./store";

/** Each write verb's value flags; `attach` may repeat. */
const TIME = "markdown file minutes text date";
const FLAGS: Record<string, string> = {
  note: TIME,
  time: TIME,
  meeting: TIME,
  update: `${TIME} attach state command`,
  create: "project summary description file attach command",
};

export const isYouTrackWriteVerb = (word: string | undefined): boolean =>
  Object.hasOwn(FLAGS, word ?? "");

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/**
 * The draft a `workit youtrack <verb>` call prints and must have shown before
 * it posts, as the verb computes it: the comment (or a new issue's
 * description, else its summary), else a time entry's text; null for a call
 * that posts no text of its own (a bare time, a state, a command, a file).
 */
export const youTrackDraftOf = (
  verb: string,
  target: string | undefined,
  values: { text?: string; summary?: string; project?: string },
  text: string | undefined,
): { target: string; text: string } | null => {
  if (verb === "create") {
    const summary = values.summary?.trim() ?? "";
    if (!values.project || !summary) return null;
    return {
      target: newIssueDraftTarget(values.project, summary),
      text: text?.trim() ? text : summary,
    };
  }
  if (!target) return null;
  // Only note and update post a comment; time and meeting read no comment flag.
  if (text !== undefined && (verb === "note" || verb === "update"))
    return { target: commentDraftTarget(target), text };
  return values.text?.trim() ? { target: timeDraftTarget(target), text: values.text } : null;
};

/** What the host shows and binds for one `workit youtrack <verb> …` call. */
export type YouTrackAsk = {
  kind: "youtrack-write";
  /** The call as the person reads it: `workit youtrack note ABC-1`. */
  action: string;
  /** The prompt: what posts, every line of it (#1156). */
  text: string;
  argvHash: string;
  contentHash: string;
};

/**
 * The ask for `args` (the words past `youtrack`: the verb, then its
 * arguments), run in `cwd`; null when it is no write or the verb would refuse
 * it before writing (an unknown flag, a missing issue, an unreadable file).
 * `load` reads a file by its resolved path: the verb passes the bytes it read
 * once and posts, so what it checks is what it sends.
 */
export const youTrackAsk = (
  args: readonly string[],
  cwd: string,
  load: (file: string) => Buffer = readFileSync,
): YouTrackAsk | null => {
  const [verb = "", ...rest] = args;
  if (!isYouTrackWriteVerb(verb)) return null;
  const known = FLAGS[verb]?.split(" ") ?? [];
  const values: Record<string, string> = {};
  const attach: string[] = [];
  const positionals: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (arg === "--") {
      positionals.push(...rest.slice(index + 1));
      break;
    }
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const value = eq >= 0 ? arg.slice(eq + 1) : rest[++index];
    if (!known.includes(name) || !value || (eq < 0 && value.startsWith("--"))) return null;
    if (name === "attach") attach.push(value);
    else values[name] = value;
  }
  const files: [string, string][] = [];
  const read = (file: string): Buffer | null => {
    try {
      const named = path.resolve(cwd, file);
      const content = load(named);
      files.push([realpathSync(named), sha256(content)]);
      return content;
    } catch {
      return null;
    }
  };
  const fromFile = values.file === undefined ? undefined : read(values.file);
  if (fromFile === null) return null;
  const lines: string[] = [];
  const text = fromFile?.toString("utf8") ?? values.markdown ?? values.description;
  const [target, extra] = positionals;
  let action = `workit youtrack ${verb} ${target}`;
  if (verb === "create") {
    if (!values.project || !values.summary?.trim() || target !== undefined) return null;
    action = `workit youtrack create --project ${values.project}`;
    lines.push(`new ${values.project} issue: ${values.summary.trim()}`);
    if (text !== undefined) lines.push("description:", ...shownText(text));
  } else {
    if (!target || !isIssueId(target) || extra !== undefined) return null;
    if (text !== undefined) lines.push("comment:", ...shownText(text));
    if (values.minutes)
      lines.push(
        `time: ${values.minutes}m on ${values.date ?? "today"}${values.text === undefined ? "" : ` ("${values.text}")`}`,
      );
    if (values.state) lines.push(`state: ${values.state}`);
  }
  if (values.command) lines.push(`command: ${values.command}`);
  for (const file of attach) {
    const content = read(file);
    if (!content) return null;
    lines.push(`attach: ${path.basename(file)} (${content.length} bytes)`);
  }
  if (!lines.length) return null;
  // Show, then post (#1196): a text never printed by `--show` is refused by
  // the verb before it asks, so the host does not ask for it either.
  const draft = youTrackDraftOf(verb, target, values, text);
  if (draft && !draftWasShown(draft.target, draft.text)) return null;
  return {
    kind: "youtrack-write",
    action,
    text: [`Yes runs ${action} once:`, ...lines].join("\n"),
    argvHash: sha256(canonicalJson(args)),
    contentHash: sha256(canonicalJson({ args, files })),
  };
};

/** The values flags `workit sessions time <id> --log` takes: what the person approves. */
const SESSION_LOG_FLAGS = new Set(["issue", "minutes", "date"]);

/** `workit sessions time … --log` (#1057 step 10): a work item from a session's draft. */
export const isSessionsLogCall = (words: readonly string[]): boolean => {
  if (words[0] !== "sessions" || words[1] !== "time") return false;
  const end = words.indexOf("--");
  return (end < 0 ? words : words.slice(0, end)).includes("--log");
};

/**
 * The ask for `workit sessions time <id> --log --issue <ISSUE> --minutes <n>
 * --date YYYY-MM-DD` (`args`: the words past `sessions`). Every value posted
 * is on the command line, so the hook shows it without opening a store; null
 * when a value is missing or malformed, which the verb refuses before writing.
 */
export const sessionsTimeAsk = (args: readonly string[]): YouTrackAsk | null => {
  const [verb, id, ...rest] = args;
  if (verb !== "time" || !id || id.startsWith("-")) return null;
  const values: Record<string, string> = {};
  let log = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (arg === "--json") continue;
    if (arg === "--log") {
      log = true;
      continue;
    }
    if (!arg.startsWith("--")) return null;
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const value = eq >= 0 ? arg.slice(eq + 1) : rest[++index];
    if (!SESSION_LOG_FLAGS.has(name) || !value || value.startsWith("--")) return null;
    values[name] = value;
  }
  const { issue, minutes, date } = values;
  if (
    !log ||
    !issue ||
    !isIssueId(issue) ||
    !minutes ||
    !/^[1-9]\d*$/u.test(minutes) ||
    !date ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(date)
  )
    return null;
  const action = `workit sessions time ${id} --log`;
  return {
    kind: "youtrack-write",
    action,
    text: [
      `Yes runs ${action} once:`,
      `time: ${minutes}m on ${date} on ${issue}, estimated from agent session ${id}`,
    ].join("\n"),
    argvHash: sha256(canonicalJson(args)),
    contentHash: sha256(canonicalJson({ args, files: [] })),
  };
};
