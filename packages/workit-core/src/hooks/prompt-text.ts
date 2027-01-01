// Pure prompt-text helpers shared across hooks (pasted-content stripping,
// relayed agent-message detection, and context-line composition).
import type { HookDecision } from "./protocol";

/** How T3 Code's server tells of a delegated task without its result: one line for each open question, then for each task. */
const T3_TASK = [
  String.raw`Delegated task (?:\(….{4}\) left a question open|\S+ has an open question)\. Use t3_pending_request with [^\n]* Otherwise ask the user first\.`,
  String.raw`Delegated task (?:[^\n]* \(….{4}\)|\S+ reached a terminal state)\. Use task_status with taskId \S+ to read the result\.`,
].join("|");
/**
 * The line with which T3 Code begins a text that nobody typed; behind it all is another's:
 * - a message of another agent, a scheduled task or a tool (`withMessageSenderNote` in its source). It
 *   leaves out this label before a slash command, so such a one counts as the person's.
 * - a delegated task that ended, with its result (`delegatedCompletionWakeDetail`).
 * - an update of a pull request that it watches, or the end of that (`pullRequestWatch.ts`).
 */
const T3_LABEL = new RegExp(
  String.raw`^\s*(?:(?:${T3_TASK})\n\n)*(?:${[
    String.raw`\[T3 Code: [^\n]*?\bnot (?:from )?the user\b`,
    String.raw`Delegated task (?:"[^\n]*" )?\[(?:completed|failed|cancelled|interrupted)\](?: in child thread \S+)? \(….{4}\):\n`,
    String.raw`Update on pull request #\d+ \(\S+\), which T3 Code is watching for you:\n`,
    String.raw`Pull request #\d+ \(\S+\) was (?:merged into [^\n]+|closed without merging), so T3 Code stopped watching it\.`,
  ].join("|")})`,
);
/** What its server writes besides: known by the whole of it, so no word of the person is taken for it. */
const T3_NOTICE = [
  T3_TASK,
  String.raw`Delegated task finished\. Read the result with task_status \{[^\n]*\}`,
  String.raw`Delegated tasks finished\. Call task_status once per taskId in \[[^\n]*\]`,
  String.raw`Delegated task \S+ (?:asked a question and is still working|is blocked on a question and cannot continue until it is answered)\. Read it with t3_pending_request [^\n]* it was answered or dismissed\.`,
  String.raw`The thread you launched, [^\n]+, ended: \w+\. Read it with t3_thread_read threadId [^\n]+\.`,
  String.raw`Your steer to thread \S+ may not have been delivered: [^\n]* before you send it again with t3_thread_send: "[^]*"`,
  String.raw`Continue where you left off\. Your last turn was cut short, [^\n]* say so instead of repeating it\.`,
  String.raw`Background task completed\.`,
  // After each turn in Codex, in a session of its own, for the suggestion in the message box.
  String.raw`Predict the human user's next message in their own words, [^\n]* Do not use tools\.`,
].join("|");
const T3_NOTICES = new RegExp(String.raw`^\s*(?:${T3_NOTICE})(?:\n\n(?:${T3_NOTICE}))*\s*$`);
/** What T3 Code puts before the person's words when they join another's message in one prompt (`restartSteerPrompt`). */
const T3_THEIRS = "\n\nUser message:\n";
/** The person's part of a prompt that begins with another's: all behind the first such mark, in doubt too much. */
const joined = (prompt: string): string | null => {
  const at = T3_LABEL.test(prompt) ? prompt.indexOf(T3_THEIRS) : -1;
  return at < 0 ? null : prompt.slice(at + T3_THEIRS.length);
};

/** `text` without the last block from `start` to `end`, when it ends with one; else as it is. */
const withoutLast = (text: string, start: string, end: string): string => {
  const at = text.endsWith(end) ? text.lastIndexOf(start) : -1;
  return at < 0 ? text : text.slice(0, at);
};
/**
 * The message without what T3 Code writes right behind it, to its very end (`buildRuntimeInstructions`);
 * null without that. Read from the end, each part once: a person may paste thousands of such blocks.
 */
const withoutRuntime = (prompt: string): string | null => {
  let rest = withoutLast(prompt.trimEnd(), "<workspace_folders>", "</workspace_folders>").trimEnd();
  rest = rest.replace(/\n(?:Use )?`t3_feedback` [^\n]*$/, "").trimEnd();
  rest = withoutLast(rest, "<pull_request_linking>", "</pull_request_linking>").trimEnd();
  const start = "<runtime_info>In case you're asked: you are running in T3 Code";
  const message = withoutLast(rest, start, "</runtime_info>");
  return message === rest || /[\r\n]/.test(rest.slice(message.length)) ? null : message;
};
/** What stands between `start` and `end` when those are the edges of `text`. */
const inside = (text: string, start: string, end: string): string | null =>
  text.length >= start.length + end.length && text.startsWith(start) && text.endsWith(end)
    ? text.slice(start.length, -end.length)
    : null;
const GUIDANCE = ["<t3_code_instructions>\n", "\n</t3_code_instructions>"] as const;
const REQUEST = ["<user_request>\n", "\n</user_request>"] as const;
/**
 * The message without what T3 Code adds; any other text as it is. It sends so the first message of an
 * Antigravity thread, and one after its guidance changed (`t3AcpPromptWithInstructions`): up to 0.1.18
 * the guidance stands before the message, later behind it. When only what it runs on changed, that stands
 * behind a plain message. The same as its `t3UserTextRange`.
 */
export const withoutT3Guidance = (prompt: string): string => {
  const plain = withoutRuntime(prompt);
  const text = (plain ?? prompt).trimEnd();
  const between = `${GUIDANCE[1]}\n\n${REQUEST[0]}`;
  const older = inside(text, GUIDANCE[0], REQUEST[1]);
  const from = older?.indexOf(between) ?? -1;
  if (older !== null && from >= 0) return older.slice(from + between.length);
  const later = inside(text, REQUEST[0], GUIDANCE[1]);
  const to = later?.lastIndexOf(`${REQUEST[1]}\n\n${GUIDANCE[0]}`) ?? -1;
  if (later !== null && to >= 0 && /\n\n\[T3 Code [0-9a-f]{16}\]$/.test(later.slice(-40)))
    return later.slice(0, to);
  return plain?.replace(/\n$/, "") ?? prompt;
};

/** How Claude Code begins what it relays itself. */
const CLAUDE_RELAY =
  /^\s*(Another Claude session sent a message\b|<agent-message\s+from=|\[SYSTEM NOTIFICATION\b|<task-notification>)/;

/**
 * A prompt that relays another agent's words, not the user's: Claude Code
 * delivers subagent hand-backs, teammate messages and background-task
 * notifications through UserPromptSubmit, T3 Code its messages through the prompt of each host.
 */
export const relayedMessage = (prompt: string): boolean =>
  CLAUDE_RELAY.test(prompt) ||
  (T3_LABEL.test(prompt) && !joined(prompt)?.trim()) ||
  T3_NOTICES.test(prompt);

/**
 * What the person wrote themselves: Claude Code puts pasted text in
 * `<pasted_content id="…">` blocks. Only the tag with the same id closes one,
 * so a pasted page cannot; one without an end goes on to the end.
 */
export const ownWords = (prompt: string): string =>
  prompt.replace(/<pasted_content(?=[\s>])([^>]*)>[^]*?(?:<\/pasted_content\1>|$)/g, " ");

/** The tag of a block that the host writes itself has two words (`<task-notification>`, `<bash-input>`). */
export const HOST_TAG = String.raw`[a-z]+[-_][\w-]+`;

/**
 * The brief that `workit sessions continue-in` starts a host with (up to 5.0.1 `sessions ask` too). Its
 * own words are the mark: the environment of `opencode run` never reaches the
 * background service that runs the plugin, and `continue-in` goes on as the
 * person's own session.
 */
const WORKIT_BRIEF =
  /^(?:Answer a question about|Continue the work of) [\w-]+ session [^]{1,2000}?\nsource: [\w-]+ session /;
/** The prompt `workit sessions loop` sent to a headless host round: one of 5.0.1 may still run after an upgrade. */
const WORKIT_LOOP_PROMPT = /^Workit sessions loop [a-z0-9-]+ \(round \d+\/\d+\)\nworktree: /;
/** Whether Workit itself wrote the whole prompt. */
export const workitPrompt = (prompt: string): boolean =>
  WORKIT_BRIEF.test(prompt) || WORKIT_LOOP_PROMPT.test(prompt);

/** What wraps a text that nobody typed. Any other tag is the person's own. */
const WRITTEN = [
  // Claude Code
  "system-reminder|task-notification|local-command-(?:stdout|stderr|caveat)|bash-(?:input|stdout|stderr)",
  "command-(?:name|message|args)|agent-message|ide_selection|ide_opened_file|new-diagnostics",
  // OpenCode
  "skill_content|background-result",
  // Codex
  "environment_context|user_instructions|turn_aborted|subagent_notification|user_shell_command",
  String.raw`skill(?=>\s*<name>)`,
  // Workit and other plugins
  String.raw`workit-[\w-]+|[A-Z]+(?:-[A-Z]+)+`,
].join("|");
const block = (name: string): string =>
  String.raw`<(?<${name}>${WRITTEN})(?=[\s>])[^>]*>[^]*?(?:<\/\k<${name}>>|(?![^]))`;
/** One or more behind each other; the first starts a line. */
const HOST_BLOCKS = new RegExp(String.raw`^[ \t]*${block("first")}(?:\s*${block("next")})*`, "gmu");
/** A skill that a command put in: it begins with the line that names its folder, or with a tag for agents. */
const SKILL = /^\s*(?:Base directory for this skill: |<[A-Z]+(?:-[A-Z]+)+>)/u;
/** How Claude Code writes `/review the login form`. */
const COMMAND_BLOCK =
  /<command-name>(?<name>[^<]*)<\/command-name>[^]*?<command-args>(?<args>[^]+?)<\/command-args>/u;

/** What the person typed themselves in a message: without pasted text and what a host, a plugin or a skill added. */
export const typedText = (prompt: string): string => {
  const message = joined(prompt) ?? prompt;
  if (workitPrompt(message) || relayedMessage(message)) return "";
  if (message.trimStart().startsWith("[Request interrupted by user")) return "";
  const command = COMMAND_BLOCK.exec(message)?.groups;
  if (command) return `${command.name} ${command.args}`.trim();
  return SKILL.test(message) ? "" : ownWords(message).replace(HOST_BLOCKS, "").trim();
};

/**
 * A message as the index keeps it. One that begins as T3 Code or Claude Code begins another's is kept
 * whole as a `report`: the person may have pasted that line and written below it, and nothing tells the
 * two apart. Claude Code marks what it relays itself, and the index leaves that out before this.
 */
export const keptText = (prompt: string): { kind: "typed" | "report"; text: string } => {
  const text = typedText(prompt);
  if (text || !(T3_LABEL.test(prompt) || CLAUDE_RELAY.test(prompt))) return { kind: "typed", text };
  const message = (found: string) => (/^\s*<agent-message\s/.test(found) ? found : "");
  return { kind: "report", text: ownWords(prompt).replace(HOST_BLOCKS, message).trim() };
};

/** `decision` with `line` added: a context grows by a line, `none` becomes one. */
export const withContextLine = (decision: HookDecision, line: string | null): HookDecision => {
  if (!line) return decision;
  if (decision.kind === "none") return { kind: "context", text: line };
  if (decision.kind === "context") return { ...decision, text: `${decision.text}\n${line}` };
  return decision;
};
