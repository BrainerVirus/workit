// `workit secret run … -- <command>` (docs/specs/secret-field.md) runs a command
// that no host sees as one. So the hook reads that command by itself, and the
// gates of a shell command judge it, before any field opens. To judge the text
// that runs, the call has to be plain: no chain, no wrapper, nothing that the
// shell still fills in.
import path from "node:path";
import { claudeRules, codexRules, type RuleRead } from "../core/heavy-rules";
import { commandOf } from "../secret/command";
import type { HookDecision } from "./protocol";
import { commandLines, shellWord, simpleCommand, skipWorkitGlobals } from "./raw-git";
import { segmentsOf, ShellAnalysisError, type ShellDialect } from "./shell-words";

const isWorkit = (word: string | undefined): boolean =>
  /(?:^|[\\/])workit(?:\.exe|\.cmd)?$|^@workit-dev\/cli(?:@\S*)?$/u.test(word ?? "");

/** The words after `workit … secret run … --`, and its `--cwd`; null for any other line. */
const secretCall = (words: readonly string[]): { tail: string[]; cwd: string | null } | null => {
  const at = words.findIndex(isWorkit);
  if (at < 0) return null;
  const { rest, cwd } = skipWorkitGlobals(words.slice(at + 1));
  const end = rest.indexOf("--");
  if (rest[0] !== "secret" || rest[1] !== "run" || end < 0) return null;
  return { tail: rest.slice(end + 1), cwd };
};

/** Every command line in it, `workit check -- …` included, or [] when it cannot be read: other gates answer that. */
const linesOf = (command: string, dialect: ShellDialect): string[][] => {
  try {
    return commandLines(command, dialect, true);
  } catch (error) {
    if (error instanceof ShellAnalysisError) return [];
    throw error;
  }
};

const PLAIN =
  "Run `workit secret run …` as a call of its own: no `cd` or variable before it (`--cwd <dir>` names the folder), no wrapper, no chain, and the command after `--` written out, a pipe or a redirect in single quotes.";

export type SecretCommandRead =
  | { kind: "run"; command: string; cwd: string }
  | { kind: "deny"; reason: string };

/** The command that a `workit secret run` in `command` would run, or why it cannot be judged; null without one. */
export const secretCommandIn = (
  cwd: string,
  command: string,
  dialect: ShellDialect = "posix",
): SecretCommandRead | null => {
  if (!/secret/u.test(command.replace(/['"\\]/gu, ""))) return null;
  const single = simpleCommand(command, dialect, 0, true);
  const [first] = segmentsOf(command, dialect);
  const call = single && isWorkit(first.words[0]) ? secretCall(first.words) : null;
  if (!call)
    return linesOf(command, dialect).some(secretCall)
      ? { kind: "deny", reason: `workit: ${PLAIN}` }
      : null;
  if (first.expands?.length)
    return {
      kind: "deny",
      reason: `workit: the shell would still change ${shellWord(first.words[first.expands[0]])}, so nobody could judge what runs. ${PLAIN}`,
    };
  return { kind: "run", command: commandOf(call.tail), cwd: path.resolve(cwd, call.cwd ?? ".") };
};

const globbed = (text: string): string =>
  text.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*");

/** Whether a host's deny rule covers a command line: `npm`, `npm publish:*`, `npm *`, or all of the tool (``). */
const covers = (pattern: string, line: string): boolean => {
  const prefix = pattern.trim().replace(/(?::\*| \*)$/u, "");
  return !prefix || new RegExp(`^${globbed(prefix)}(?:\\s.*)?$`, "su").test(line);
};

const RULES: Readonly<Record<string, (cwd: string) => RuleRead>> = {
  claude_code: (cwd) => claudeRules(cwd),
  codex_cli: (cwd) => codexRules(cwd),
  codex_desktop: (cwd) => codexRules(cwd),
};

/**
 * What the person forbids in their host's own rules: the host reads only
 * `workit secret run`. An ask is no obstacle, since the field is one. OpenCode
 * judges the command of its tool itself.
 */
export const hostForbids = (host: string, cwd: string, command: string): HookDecision => {
  const rules = RULES[host]?.(cwd);
  if (!rules) return { kind: "none" };
  const why =
    rules === "unreadable"
      ? "the host's own permission rules cannot be read, so nobody knows whether they forbid this command"
      : linesOf(command, "posix").some((words) => {
            const [name = "", ...args] = words;
            const line = [name.split(/[\\/]/u).at(-1), ...args].join(" ");
            return rules.forbidden?.some(
              (pattern) => covers(pattern, line) || covers(pattern, words.join(" ")),
            );
          })
        ? "a rule of the host forbids this command"
        : null;
  return why
    ? {
        kind: "deny",
        reason: `workit: ${why}. No field opened. Tell the user; they can run it in their own terminal.`,
        unblock: null,
      }
    : { kind: "none" };
};
