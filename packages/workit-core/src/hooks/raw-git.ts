// Raw git/forge commands on an agent's shell (audit B1/B2). Workit's delivery
// rules (merge grant, verdict gate, protected branches, session trailer) live
// in its own verbs, so a raw command skips them. The pre-tool hook:
//   - refuses, inside a Workit workspace, the raw forms that bypass a gate:
//     `gh pr merge`, `glab mr merge`, and `git push` to the workspace's push
//     remote onto a protected branch or the default target, naming the
//     workit command;
//   - lets routine raw commands run (`git commit`, a feature-branch push,
//     `gh pr create`, `glab mr create`) with a short nudge, once per kind per
//     session, only for an agent no start text told how to run git
//     (steering.ts), and none on a command that runs workit. Read-only
//     commands (`gh pr view|checks`, `git status`) get none.
// A raw `git commit` is recorded as the session's `commit.recorded` row so
// the author's own verdict never reads as independent. The pre-tool hook
// notes HEAD before the command (a marker in the commit's own repository);
// the post-tool hook records only a commit that moved HEAD away from it and
// was made after it, and that no other session claims. Hosts without a
// post-tool event settle the marker on the session's next shell command.
//
// Classification is string parsing only. Git is spawned only to read the new
// commit after a raw commit and the push remote before a deny; HEAD and the
// current branch are read from the git dir. Every failure answers "no
// decision": hooks fail open.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { releaseBranch, resolveBranchPolicyFor, validateBranchNameFor } from "../core/branch";
import { grantsMatter, rawGrantDenial, type GrantKind } from "../autonomy";
import { releaseTagPrefixOf } from "../core/branch-policy";
import {
  packageOfTag,
  packageTagShapes,
  workspaceReleasePackages,
  type ReleasePackage,
} from "../core/release-packages";
import { readConfigTyped } from "../core/config";
import { pushTarget, remoteKey, type LazyTarget } from "../core/remotes";
import {
  resolveRuntimeWorkspacePolicy,
  resolveRuntimeWorkspaceVcs,
  workspaceReleaseTagPrefix,
} from "../core/workspaces";
import { appendHookObserved, readLedger } from "../ledger";
import { resolveStore, resolveTaskKey, type StoreLocation } from "../store/paths";
import type { HookDecision, HookInput } from "./protocol";
import { readSessionMarker, sessionMarkerFile, writeSessionMarker } from "./session-marker";
import { segmentsOf, ShellAnalysisError, type Segment, type ShellDialect } from "./shell-words";
import {
  MAX_SCRIPT_DEPTH,
  ScriptDepthError,
  takesValue,
  WRAPPERS as ALL_WRAPPERS,
  wrapperName,
  type Wrapper,
} from "./shell-wrappers";

const NONE: HookDecision = { kind: "none" };

/** One git/gh/glab invocation: its arguments after global options, and the
 * directory it runs in relative to the hook's cwd (`cd x`, `git -C x`).
 * `dir` is undefined when it cannot be known (`cd -`, `cd $X`, an unmatched
 * `popd`): such an invocation never gets a decision. */
export type RawInvocation = {
  tool: "git" | "gh" | "glab";
  dir: string | null | undefined;
  args: string[];
  /** git's global options that change its configuration (`-c k=v`,
   * `--config-env`, `--git-dir`): replayed when its config is read. */
  config?: string[];
  /** Assignments before the command that change git's configuration
   * (`GIT_CONFIG_*`, `GIT_DIR`): replayed the same way. */
  env?: Record<string, string>;
  /** Its standard input when the command line spells it out: a heredoc, a
   * here-string or a literal `echo …|`/`printf …|`. */
  stdin?: string;
  /** gh/glab: the indexes into `args` of the words the shell expands (`"$Q"`,
   * `$(cat q)`), or `all` when another command builds them (`xargs`, `find -exec`). */
  expanded?: number[] | "all";
  /** The variable or option that moved git to a repository the hook cannot
   * read (`GIT_DIR=$X`, `--git-dir "$X"`): `dir` is then undefined. */
  redirect?: string;
};

export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "yash", "fish"]);
export const POWERSHELLS = new Set(["pwsh", "powershell"]);
export const EVALS = new Set(["eval", "iex", "invoke-expression"]);
/**
 * Wrappers that run the command after their options (shell-wrappers.ts),
 * less `chrt`, the package runners, `busybox` and `!` (a keyword here).
 */
export const WRAPPERS: Readonly<Record<string, Wrapper>> = Object.fromEntries(
  Object.entries(ALL_WRAPPERS).filter(([name]) => !/^(?:chrt|npx|bunx|busybox|!)$/.test(name)),
);
/** Shell keywords that open a compound command: the command follows them. */
export const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{"]);
const DECLARATIONS = new Set(["export", "local", "declare", "readonly", "typeset"]);
const SCRIPT_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/;
export const CD = new Set(["cd", "chdir", "set-location", "sl"]);
export const PUSHD = new Set(["pushd", "push-location"]);
export const POPD = new Set(["popd", "pop-location"]);
/** git global options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set([
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
]);
/** git global options that change which configuration it reads. */
const GIT_CONFIG_OPTIONS = new Set(["-c", "--config-env", "--git-dir"]);
/** Environment that changes which configuration git reads; nothing that runs code. */
// Also what decides where a push or a forge call goes (the grant target).
const GIT_CONFIG_ENV =
  /^(?:GIT_(?:CONFIG\w*|DIR|COMMON_DIR|WORK_TREE|SSH|SSH_COMMAND|PROXY_COMMAND|EXEC_PATH)|GH_HOST|GH_REPO|GITLAB_HOST|GL_HOST)$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;
/** Nested scripts (`bash -c`, `eval`, aliases) are followed this deep. */
const MAX_DEPTH = MAX_SCRIPT_DEPTH;
/** One word expands to at most this many (loop lists, brace lists). */
const MAX_EXPANSIONS = 16;

type Dir = string | null | undefined;

const isAbsolute = (value: string) =>
  path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");

/** `$PWD`, `$(pwd)`, `$(git rev-parse --show-toplevel)`: the directory the shell is in. */
const HERE =
  /^(?:\$PWD|\$\{PWD\}|\$\(\s*pwd\s*\)|`pwd`|\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\))(?=$|[\\/])/;

const joinDir = (base: Dir, raw: string): Dir => {
  const next = raw.replace(HERE, ".");
  if (base === undefined || /[$`*?]/.test(next) || next === "-") return undefined;
  const expanded =
    next === "~" || next.startsWith("~/") ? path.join(os.homedir(), next.slice(1)) : next;
  return base === null || isAbsolute(expanded) ? expanded : path.join(base, expanded);
};

/** An inner script's directory, relative to the one it was started in. */
const rebase = (base: Dir, inner: Dir): Dir =>
  inner === null ? base : inner === undefined ? undefined : joinDir(base, inner);

/** The directory operand of `cd`/`Set-Location` (`-Path x`, `-LiteralPath x`). */
export const cdTarget = (words: string[]): string | null => {
  const args = words.slice(1);
  const flag = args.findIndex((word) => /^-(?:literal)?path$/i.test(word));
  if (flag >= 0) return args[flag + 1] ?? null;
  return args.find((word) => word === "-" || !word.startsWith("-")) ?? null;
};

/**
 * Drop env assignments, compound-command keywords (`if`, `do`, `{`) and
 * wrappers (`sudo`, `env -i`, `timeout 30`) with their options. The
 * assignments that change git's configuration are kept aside.
 */
const stripPrefixes = (input: string[]): { words: string[]; env: Record<string, string> } => {
  let words = input;
  const env: Record<string, string> = {};
  for (;;) {
    const first = words[0];
    if (first === undefined) return { words, env };
    // `NAME+=value` before a command is an assignment too.
    const assignment = ASSIGNMENT.exec(first.replace(/^(\w+)\+=/, "$1="));
    if (assignment) {
      if (GIT_CONFIG_ENV.test(assignment[1])) env[assignment[1]] = assignment[2];
      words = words.slice(1);
    } else if (KEYWORDS.has(first)) words = words.slice(1);
    // `function f { …` defines f to run its body: the body is read where it stands.
    else if (first === "function") words = words.slice(2);
    else if (Object.hasOwn(WRAPPERS, commandName(first))) {
      const name = commandName(first);
      words = words.slice(1);
      while (words[0]?.startsWith("-") && words[0] !== "--")
        words = words.slice(takesValue(WRAPPERS[name].values, words[0]) ? 2 : 1);
      if (words[0] === "--") words = words.slice(1);
      words = words.slice(WRAPPERS[name].operands ?? 0);
    } else return { words, env };
  }
};

export const commandName = wrapperName;

const VARIABLE = /\$(?:\{(\w+)\}|(\w+))/g;

/** One word with the known variables substituted (a loop list gives several). */
const expandWord = (word: string, vars: ReadonlyMap<string, string[]>): string[] => {
  if (!word.includes("$")) return [word];
  let results = [""];
  let last = 0;
  for (const match of word.matchAll(VARIABLE)) {
    const values = vars.get(match[1] ?? match[2]) ?? [match[0]];
    const before = word.slice(last, match.index);
    results = results
      .flatMap((result) => values.map((value) => result + before + value))
      .slice(0, MAX_EXPANSIONS);
    last = match.index + match[0].length;
  }
  return results.map((result) => result + word.slice(last));
};

/** Every command line a segment stands for once its known variables are substituted. */
const substitute = (words: string[], vars: ReadonlyMap<string, string[]>): string[][] => {
  if (vars.size === 0) return [words];
  let lines: string[][] = [[]];
  for (const word of words) {
    const values = expandWord(word, vars);
    lines = lines
      .flatMap((line) => values.map((value) => [...line, value]))
      .slice(0, MAX_EXPANSIONS);
  }
  return lines;
};

/**
 * A segment that only assigns (`B=x`, `export B=x`) or opens a `for` loop
 * over literal words: the variables it sets. Null for any other segment.
 */
const assignments = (
  words: string[],
  vars: ReadonlyMap<string, string[]>,
): Array<[string, string[]]> | null => {
  if (words[0] === "for" && words[2] === "in" && /^\w+$/.test(words[1] ?? "")) {
    const values = words.slice(3).flatMap((word) => expandWord(word, vars));
    return [[words[1], values.slice(0, MAX_EXPANSIONS)]];
  }
  let rest = words;
  if (DECLARATIONS.has(rest[0] ?? "")) {
    rest = rest.slice(1);
    while (rest[0]?.startsWith("-")) rest = rest.slice(1);
  }
  if (rest.length === 0 || !rest.every((word) => ASSIGNMENT.test(word))) return null;
  return rest.map((word) => {
    const [, name, value] = ASSIGNMENT.exec(word)!;
    return [name, expandWord(value, vars)];
  });
};

/** What a literal producer piped into the next command writes (`echo x |`, `printf 'x\n' |`). */
const literalOutput = (segment: Segment | undefined): string | undefined => {
  if (!segment?.pipe) return undefined;
  const { words } = stripPrefixes(segment.words);
  const name = commandName(words[0]);
  if (name === "echo") {
    let args = words.slice(1);
    while (/^-[neE]+$/.test(args[0] ?? "")) args = args.slice(1);
    return args.join(" ");
  }
  if (name === "printf") {
    const [format = "", ...args] = words.slice(1);
    return (args.length ? args.join("\n") : format).replace(/\\n/g, "\n");
  }
  if (name === "cat" && words.length === 1 && segment.stdin) return segment.stdin.join("\n");
  return undefined;
};

export const stdinOf = (segment: Segment, previous: Segment | undefined): string | undefined =>
  segment.stdin ? segment.stdin.join("\n") : literalOutput(previous);

/** xargs options that take a value (`-n 1`, `-d '\n'`, BSD's `-R 2`). */
const XARGS_VALUES = new Set(
  ["-n", "-L", "-l", "-P", "-d", "-E", "-e", "-s", "-a", "-R", "--arg-file", "--delimiter"].concat([
    "--max-args",
    "--max-lines",
    "--max-procs",
    "--eof",
    "--max-chars",
    "--process-slot-var",
  ]),
);

/**
 * The commands `xargs …` runs: its command with the input appended, with
 * `-I R` replaced per input line, or with BSD's `-J R` word replaced by
 * every input word at once. Input that is not spelled out on
 * the command line adds nothing, like a `$VAR` name it stays unjudged.
 */
export const xargsCommands = (words: string[], input: string | undefined): string[][] => {
  let replace: string | null = null;
  let insert: string | null = null;
  let index = 1;
  for (; index < words.length; index++) {
    const word = words[index];
    if (word === "--") {
      index++;
      break;
    }
    if (!word.startsWith("-")) break;
    if (word === "-I") replace = words[++index] ?? "{}";
    else if (word === "-J") insert = words[++index] ?? null;
    else if (/^-J./.test(word)) insert = word.slice(2);
    else if (word === "--replace" || word === "-i") replace = "{}";
    else if (word.startsWith("--replace=")) replace = word.slice("--replace=".length);
    else if (/^-[Ii]./.test(word)) replace = word.slice(2);
    else if (XARGS_VALUES.has(word)) index++;
  }
  const command = words.slice(index);
  if (command.length === 0) return [];
  if (input === undefined) return [command];
  const fed = input.split(/\s+/).filter(Boolean);
  // BSD `-J R`: the first word that is exactly R takes every input word; none, they are appended.
  const at = insert === null ? -1 : command.indexOf(insert);
  if (at >= 0) return [[...command.slice(0, at), ...fed, ...command.slice(at + 1)]];
  if (replace === null) return [[...command, ...fed]];
  const token = replace;
  return input
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_EXPANSIONS)
    .map((line) => command.map((word) => word.replaceAll(token, line)));
};

/** The commands `find … -exec cmd … ;` runs. */
export const findCommands = (words: string[]): string[][] => {
  const found: string[][] = [];
  for (let index = 1; index < words.length; index++) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(words[index])) continue;
    const end = words.findIndex((word, at) => at > index && (word === ";" || word === "+"));
    found.push(words.slice(index + 1, end < 0 ? undefined : end));
    if (end < 0) break;
    index = end;
  }
  return found;
};

/**
 * `pwsh` and Windows PowerShell parameters as each matches them: the full
 * name, the shortest prefix it takes, exact aliases, and what it does.
 * `script` runs the rest of the line (`-Command`) or the next word
 * (`-CommandWithArgs`), `encoded` decodes it, `opaque` runs or loads code
 * Workit does not read (a file, a settings or session config, a login
 * profile, stdin after the script), `value` takes one word, `info` prints and
 * exits, `switch` takes none.
 */
type PowershellParameter = {
  name: string;
  min: number;
  aliases?: string[];
  kind: "script" | "args" | "encoded" | "opaque" | "value" | "info" | "switch";
  /** `pwsh` only, or Windows PowerShell only. */
  host?: "pwsh" | "powershell";
};
const POWERSHELL_PARAMETERS: PowershellParameter[] = [
  { name: "command", min: 1, kind: "script" },
  { name: "commandwithargs", min: 8, aliases: ["cwa"], kind: "args", host: "pwsh" },
  { name: "configurationname", min: 7, aliases: ["config"], kind: "opaque" },
  { name: "configurationfile", min: 14, kind: "opaque", host: "pwsh" },
  { name: "custompipename", min: 2, kind: "value", host: "pwsh" },
  { name: "encodedcommand", min: 3, aliases: ["e", "ec"], kind: "encoded" },
  { name: "encodedarguments", min: 8, aliases: ["ea"], kind: "opaque", host: "pwsh" },
  { name: "executionpolicy", min: 2, aliases: ["ep"], kind: "value" },
  { name: "file", min: 1, kind: "opaque" },
  { name: "help", min: 1, aliases: ["?"], kind: "info" },
  { name: "inputformat", min: 3, aliases: ["if"], kind: "value" },
  { name: "interactive", min: 4, aliases: ["i"], kind: "switch", host: "pwsh" },
  { name: "login", min: 1, kind: "opaque", host: "pwsh" },
  { name: "mta", min: 3, kind: "switch" },
  { name: "noexit", min: 3, kind: "opaque" },
  { name: "nologo", min: 3, kind: "switch" },
  { name: "noninteractive", min: 3, kind: "switch" },
  { name: "noprofile", min: 3, kind: "switch" },
  { name: "noprofileloadtime", min: 10, kind: "switch", host: "pwsh" },
  { name: "outputformat", min: 1, aliases: ["of"], kind: "value" },
  { name: "psconsolefile", min: 2, kind: "opaque", host: "powershell" },
  { name: "settingsfile", min: 2, aliases: ["settings"], kind: "opaque", host: "pwsh" },
  { name: "sshservermode", min: 2, aliases: ["sshs"], kind: "opaque", host: "pwsh" },
  { name: "sta", min: 3, kind: "switch" },
  { name: "version", min: 1, kind: "info", host: "pwsh" },
  { name: "version", min: 1, kind: "value", host: "powershell" },
  { name: "windowstyle", min: 1, kind: "value" },
  { name: "workingdirectory", min: 2, aliases: ["wd"], kind: "value" },
];

/** What `pwsh`/`powershell` runs: the script text Workit reads, and whether it also runs code it cannot. */
const powershellRun = (
  words: string[],
  stdin?: string,
): { script: string | null; opaque: boolean } => {
  const { script, opaque, dir } = powershellParameters(words, stdin);
  // `-WorkingDirectory X` before the script moves there first: the script's paths are X's.
  return {
    script:
      script !== null && dir !== undefined
        ? `Set-Location -LiteralPath '${dir.replaceAll("'", "''")}'; ${script}`
        : script,
    opaque,
  };
};

/** `powershellRun` before its `-WorkingDirectory` (`dir`) is applied. */
const powershellParameters = (
  words: string[],
  stdin?: string,
): { script: string | null; opaque: boolean; dir?: string } => {
  const host = /powershell/i.test(words[0] ?? "") ? "powershell" : "pwsh";
  let opaque = false;
  let dir: string | undefined;
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    // Windows PowerShell runs its positional words as a command; `pwsh`'s is a script file.
    if (!/^[-/]/.test(word))
      return host === "powershell"
        ? { script: words.slice(index).join(" "), opaque, dir }
        : { script: null, opaque: true };
    const [, key = "", glued] = /^(?:--?|\/)([^:=]*)(?:[:=](.*))?$/s.exec(word) ?? [];
    const flag = key.toLowerCase();
    // A parameter PowerShell matches by its aliases or a long enough prefix; none, or two, is code
    // Workit cannot place, so the rest is read as switches and the command counts as opaque.
    const matches = POWERSHELL_PARAMETERS.filter(
      (parameter) =>
        (parameter.host ?? host) === host &&
        flag !== "" &&
        (parameter.aliases?.includes(flag) ||
          (flag.length >= parameter.min && parameter.name.startsWith(flag))),
    );
    if (matches.length !== 1) {
      opaque = true;
      continue;
    }
    const [{ kind, name }] = matches;
    const value = glued ?? words[index + 1];
    if (name === "workingdirectory") dir = value;
    if (kind === "info") return { script: null, opaque: opaque || index < words.length - 1 };
    if (kind === "encoded") {
      try {
        return {
          script: Buffer.from(value ?? "", "base64").toString("utf16le"),
          opaque: true,
          dir,
        };
      } catch {
        return { script: null, opaque: true };
      }
    }
    if (kind === "args")
      return {
        script: value ?? null,
        opaque: opaque || glued !== undefined || value === undefined,
        dir,
      };
    if (kind === "script") {
      // `-c -` reads the script on stdin; `-Command:…` is not a form Workit reads.
      if (value === "-") return { script: stdin ?? null, opaque: true, dir };
      const rest =
        glued === undefined ? words.slice(index + 1) : [glued, ...words.slice(index + 1)];
      return {
        script: rest.join(" ") || null,
        opaque: opaque || glued !== undefined || !rest.length,
        dir,
      };
    }
    opaque ||= kind === "opaque";
    if (kind !== "switch" && glued === undefined) index++;
  }
  // No script: it reads one on stdin (`… | pwsh`, `pwsh -s`) or runs interactively.
  return { script: null, opaque: true };
};

/**
 * The script `pwsh`/`powershell` runs: `-Command …` (the rest of the line),
 * `-CommandWithArgs`, `-EncodedCommand` (base64 UTF-16LE), or Windows
 * PowerShell's positional command. Null for a script file or an interactive shell.
 */
export const powershellScript = (words: string[], stdin?: string): string | null =>
  powershellRun(words, stdin).script;

/**
 * Whether `pwsh`/`powershell` runs code a reader cannot see as text: a
 * `-File` script, `-EncodedCommand` (also glued, `-enc:<b64>`), a `-Command`
 * glued to its parameter or read from stdin (`-c -`), a parameter that loads
 * code (`-SettingsFile`, `-ConfigurationName`, `-PSConsoleFile`, `-Login`,
 * `-NoExit`), one PowerShell would not match by itself, `pwsh`'s positional
 * script file, or no script at all (`… | pwsh`: stdin).
 */
export const powershellOpaque = (words: string[]): boolean => powershellRun(words).opaque;

/** The script `cmd /c …` (or `/k`) runs. */
export const cmdScript = (words: string[]): string | null => {
  const at = words.findIndex((word, index) => index > 0 && /^\/[ck]$/i.test(word));
  if (at > 0) return words.slice(at + 1).join(" ");
  const attached = words.find((word, index) => index > 0 && /^\/[ck]./i.test(word));
  return attached
    ? [attached.slice(2), ...words.slice(words.indexOf(attached) + 1)].join(" ")
    : null;
};

/** What a `<( … )` operand reads as a file: a literal producer's output (`<(echo 'x')`). */
const processSubstitutionText = (word: string | undefined): string | undefined => {
  const inner = /^<\(([\s\S]*)\)$/.exec(word ?? "")?.[1];
  if (inner === undefined) return undefined;
  const segments = segmentsOf(inner);
  return segments.length === 1 ? literalOutput({ ...segments[0], pipe: true }) : undefined;
};

/**
 * The script a posix shell runs: `-c '…'`, a `<( … )` script operand, else
 * its stdin when it has no script operand.
 */
export const shellScript = (words: string[], stdin: string | undefined): string | undefined => {
  const flag = words.findIndex((word, index) => index > 0 && SCRIPT_FLAG.test(word));
  if (flag > 0) return words[flag + 1] === "--" ? words[flag + 2] : words[flag + 1];
  const operand = words.slice(1).find((word) => !word.startsWith("-"));
  if (operand !== undefined) return processSubstitutionText(operand);
  return stdin;
};

/** The command `script -c '…'` (util-linux) runs. */
export const scriptCommand = (words: string[]): string | undefined => {
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (word === "--command" || /^-[a-zA-Z]*c$/.test(word)) return words[index + 1];
    if (word.startsWith("--command=")) return word.slice("--command=".length);
  }
  return undefined;
};

/** GNU parallel options that take a value. */
const PARALLEL_VALUES = new Set(["-j", "--jobs", "-N", "-n", "-S", "--sshlogin", "-P", "--delay"]);

/** The commands `parallel cmd … ::: a b` runs: one per argument after `:::`. */
export const parallelCommands = (words: string[]): string[][] => {
  let index = 1;
  while (index < words.length && words[index].startsWith("-"))
    index += PARALLEL_VALUES.has(words[index]) ? 2 : 1;
  const separator = words.indexOf(":::", index);
  const command = words.slice(index, separator < 0 ? undefined : separator);
  if (separator < 0) return command.length ? [command] : [];
  return words
    .slice(separator + 1)
    .filter((arg) => !arg.startsWith(":::"))
    .slice(0, MAX_EXPANSIONS)
    .map((arg) =>
      command.some((word) => word.includes("{}"))
        ? command.map((word) => word.replaceAll("{}", arg))
        : [...command, arg],
    );
};

/** PowerShell `Start-Process` parameters that take a value, besides -FilePath and -ArgumentList. */
const START_PROCESS_VALUES =
  /^-(?:workingdirectory|wd|redirectstandard\w*|verb|windowstyle|credential|environment)$/i;

/** The command line `Start-Process git -ArgumentList 'push','origin'` starts. */
const startProcessCommand = (words: string[]): string[] | null => {
  let file: string | undefined;
  let args: string | undefined;
  const positionals: string[] = [];
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    const flag = word.startsWith("-") ? word.slice(1).toLowerCase() : null;
    if (flag === null) positionals.push(word);
    else if (flag && "filepath".startsWith(flag)) file = words[++index];
    else if (flag && (flag === "args" || "argumentlist".startsWith(flag))) args = words[++index];
    else if (START_PROCESS_VALUES.test(word)) index++;
  }
  file ??= positionals.shift();
  args ??= positionals.shift();
  if (!file) return null;
  return [file, ...(args ?? "").split(/[\s,]+/).filter(Boolean)];
};

/** `env -S 'cmd args'` (`--split-string`): the command line it splits, or null. */
const splitString = (line: string[]): string | null => {
  if (commandName(line[0]) !== "env") return null;
  for (let index = 1; index < line.length; index++) {
    const word = line[index];
    if (word === "-S" || word === "--split-string") return line.slice(index + 1).join(" ");
    if (word.startsWith("--split-string=")) return line.slice(index).join(" ").slice(15);
    if (/^-S./.test(word)) return [word.slice(2), ...line.slice(index + 1)].join(" ");
    if (!word.startsWith("-") && !ASSIGNMENT.test(word)) return null;
  }
  return null;
};

/** git config options that read, list or remove: nothing is set. */
const CONFIG_READS =
  /^(?:--get\S*|-l|--list|--unset\S*|--remove-section|--rename-section|-e|--edit|--show-\S+|--name-only)$/;

/**
 * The `-c` options equivalent to what one git invocation sets for the ones
 * after it in the same command: `remote add|set-url <name> <url>` and
 * `config [scope] <key> <value>` (`config set <key> <value>`).
 */
const configSetBy = (args: readonly string[]): string[] => {
  const positionals = args.filter((arg, index) => index > 0 && !arg.startsWith("-"));
  if (args[0] === "remote" && (positionals[0] === "add" || positionals[0] === "set-url")) {
    const [, name, url] = positionals;
    const key = args.includes("--push") ? "pushurl" : "url";
    return name && url ? ["-c", `remote.${name}.${key}=${url}`] : [];
  }
  if (args[0] !== "config" || args.some((arg) => CONFIG_READS.test(arg))) return [];
  const [key, value] = positionals[0] === "set" ? positionals.slice(1) : positionals;
  return key?.includes(".") && value !== undefined && positionals.length <= 3
    ? ["-c", `${key}=${value}`]
    : [];
};

/**
 * A git invocation from the words after `git`: global options are read up
 * to the subcommand; `-C` moves the directory and the configuration options
 * are kept so an alias is resolved under them.
 */
export const gitInvocation = (
  words: string[],
  dir: Dir,
  env: Record<string, string> = {},
  stdin?: string,
  inherited: string[] = [],
): RawInvocation => {
  let here = dir;
  const config = [...inherited];
  let gitDir = env.GIT_DIR;
  let from = "GIT_DIR";
  let index = 0;
  for (; index < words.length; index++) {
    const word = words[index];
    if (word === "-C") here = words[index + 1] ? joinDir(here, words[++index]) : here;
    else if (GIT_CONFIG_OPTIONS.has(word)) {
      if (word === "--git-dir") [gitDir, from] = [words[index + 1], "--git-dir"];
      if (words[index + 1] !== undefined) config.push(word, words[++index]);
    } else if (/^--(?:config-env|git-dir)=/.test(word)) {
      if (word.startsWith("--git-dir="))
        [gitDir, from] = [word.slice("--git-dir=".length), "--git-dir"];
      config.push(word);
    } else if (GIT_VALUE_OPTIONS.has(word)) index++;
    else if (!word.startsWith("-")) break;
  }
  // The common directory holds the refs and remotes a push reads (#545).
  if (env.GIT_COMMON_DIR) [gitDir, from] = [env.GIT_COMMON_DIR, "GIT_COMMON_DIR"];
  // `--git-dir x/.git` (or GIT_DIR) works on the repository at x, wherever the shell is.
  const known = here !== undefined;
  if (gitDir) here = joinDir(here, gitDir.replace(/(?:^|[\\/]+)\.git[\\/]*$/, "") || ".");
  return {
    tool: "git",
    dir: here,
    args: words.slice(index),
    ...(config.length ? { config } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(stdin === undefined ? {} : { stdin }),
    ...(known && here === undefined ? { redirect: from } : {}),
  };
};

/**
 * Every git/gh/glab invocation in a shell command: `&&`/`;`/`|` chains,
 * `cd`/`pushd`/`popd` before it (scoped to `( … )` groups), `git -C dir`,
 * env prefixes, compound commands (`if`, `for`, `{ …; }`), literal
 * variables and loop lists, command substitutions, `bash -c '…'`, `eval`,
 * `xargs`, `find -exec`, `pwsh -Command`/`-EncodedCommand`, `cmd /c` and
 * shells fed a heredoc or a literal pipe. One hook call asks several
 * times for the same command: the last answers are kept.
 */
export function rawInvocations(
  command: string,
  dialect: ShellDialect = "posix",
  depth = 0,
  inherited: Record<string, string> = {},
): readonly RawInvocation[] {
  if (depth > 0) return walk(command, dialect, depth, undefined, inherited);
  const key = `${dialect}\0${command}`;
  const cached = RECENT.get(key);
  if (cached) return cached;
  let found: RawInvocation[];
  try {
    found = walk(command, dialect, depth);
  } catch (error) {
    throw error instanceof ShellAnalysisError
      ? error
      : new ShellAnalysisError(error instanceof Error ? error.message : String(error));
  }
  RECENT.set(key, found);
  if (RECENT.size > 8) RECENT.delete(RECENT.keys().next().value as string);
  return found;
}

/** The invocations of the last few commands parsed (pure: same text, same answer). */
const RECENT = new Map<string, readonly RawInvocation[]>();

/**
 * Every command line a shell command runs, past the same wrappers, nesting
 * and chains rawInvocations reads (`bash -c '…'`, `flock f -c '…'`, `xargs`,
 * `timeout 30`, env prefixes): the words after the prefixes, outermost first.
 */
export function commandLines(command: string, dialect: ShellDialect = "posix"): string[][] {
  const lines: string[][] = [];
  try {
    walk(command, dialect, 0, lines);
  } catch (error) {
    throw error instanceof ShellAnalysisError
      ? error
      : new ShellAnalysisError(error instanceof Error ? error.message : String(error));
  }
  return lines;
}

function walk(
  command: string,
  dialect: ShellDialect,
  depth: number,
  seen?: string[][],
  inherited: Record<string, string> = {},
): RawInvocation[] {
  const found: RawInvocation[] = [];
  let dir: Dir = null;
  const groups: Array<{ dir: Dir; stack: Dir[] }> = [];
  let stack: Dir[] = [];
  const vars = new Map<string, string[]>();
  // `export GIT_DIR=…` and earlier `git remote add` / `git config` in the
  // same command change what the git invocations after them see.
  const exported: Record<string, string> = { ...inherited };
  // A nested shell inherits the exports and its own prefix (`GIT_DIR=x bash -c …`).
  let prefix: Record<string, string> = {};
  const sessionConfig: string[] = [];
  const nested = (script: string | null | undefined, inner: ShellDialect) => {
    if (!script) return;
    if (depth >= MAX_DEPTH) throw new ScriptDepthError();
    const env = { ...exported, ...prefix };
    const inside = seen
      ? walk(script, inner, depth + 1, seen, env)
      : rawInvocations(script, inner, depth + 1, env);
    for (const invocation of inside)
      found.push({ ...invocation, dir: rebase(dir, invocation.dir) });
  };
  const visit = (
    input: string[],
    stdin: string | undefined,
    hops: number,
    expands: readonly number[] | "all" = "all",
  ) => {
    // PowerShell `$x = git …`: the assignment runs the command.
    const line = /^\$[\w:]+$/.test(input[0] ?? "") && input[1] === "=" ? input.slice(2) : input;
    const split = splitString(line);
    if (split !== null) return nested(split, "posix");
    const { words, env } = stripPrefixes(line);
    prefix = env;
    const name = commandName(words[0]);
    if (!name) return;
    seen?.push(words);
    // `flock <file> -c '…'`: the wrapper's script.
    if (name === "-c" || name === "--command") return nested(words[1], "posix");
    // A wrapper run (`xargs`, `find -exec`, `workit check --`) is one more hop.
    const runs = (lines: string[][]) => {
      if (lines.length && hops >= MAX_DEPTH) throw new ScriptDepthError();
      for (const next of lines) visit(next, undefined, hops + 1);
    };
    // The gates judge what `workit check … -- <cmd>` runs as if it ran raw.
    // (The heavy-command reader, `seen`, stops at workit: a wrapped command
    // already runs under the lease.)
    const wrapped = seen ? null : workitCheckTail(words);
    if (wrapped) {
      // `--cwd <dir>` is where the wrapped command runs, not the shell's directory.
      const outer = dir;
      if (wrapped.cwd !== null) dir = joinDir(dir, wrapped.cwd);
      if ("script" in wrapped) nested(wrapped.script, "posix");
      else runs([wrapped.argv]);
      dir = outer;
      return;
    }
    if (CD.has(name)) {
      const target = cdTarget(words);
      dir = target === null ? os.homedir() : joinDir(dir, target);
    } else if (PUSHD.has(name)) {
      const target = cdTarget(words);
      stack.push(dir);
      dir = target === null || target === "-" ? undefined : joinDir(dir, target);
    } else if (POPD.has(name)) dir = stack.length ? stack.pop() : undefined;
    else if (EVALS.has(name)) {
      // `Invoke-Expression -Command '…'`: the parameter name is not script.
      const args = /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(words[1] ?? "")
        ? words.slice(2)
        : words.slice(1);
      nested(args.join(" "), dialect);
    } else if (SHELLS.has(name)) nested(shellScript(words, stdin), "posix");
    else if ((name === "source" || name === ".") && dialect === "posix")
      nested(processSubstitutionText(words[1]), "posix");
    else if (name === "trap" && dialect === "posix" && !/^-[lp]$/.test(words[1] ?? ""))
      nested(words[1], "posix");
    else if (name === "script") nested(scriptCommand(words), "posix");
    else if (name === "parallel") runs(parallelCommands(words));
    else if (dialect === "powershell" && /^(?:start-process|saps|start)$/.test(name)) {
      const started = startProcessCommand(words);
      if (started) runs([started]);
    } else if (POWERSHELLS.has(name)) nested(powershellScript(words, stdin), "powershell");
    else if (name === "cmd") nested(cmdScript(words), "powershell");
    else if (name === "xargs" || name === "find")
      runs(name === "xargs" ? xargsCommands(words, stdin) : findCommands(words));
    else if (name === "gh" || name === "glab") {
      // `words` is `input` past its prefixes: an index into `input` less that many, less the tool.
      const shift = input.length - words.length + 1;
      const expanded =
        expands === "all" ? expands : expands.filter((at) => at >= shift).map((at) => at - shift);
      found.push({
        tool: name,
        dir,
        args: words.slice(1),
        ...(Object.keys({ ...exported, ...env }).length ? { env: { ...exported, ...env } } : {}),
        ...(stdin === undefined ? {} : { stdin }),
        ...(expanded.length ? { expanded } : {}),
      });
    } else if (name === "git") {
      const invocation = gitInvocation(
        words.slice(1),
        dir,
        { ...exported, ...env },
        stdin,
        sessionConfig,
      );
      found.push(invocation);
      sessionConfig.push(...configSetBy(invocation.args));
    }
  };
  const segments = segmentsOf(command, dialect);
  for (const [index, segment] of segments.entries()) {
    if (segment.group === "open") {
      groups.push({ dir, stack: [...stack] });
      continue;
    }
    if (segment.group === "close") {
      const saved = groups.pop();
      if (saved) ({ dir, stack } = saved);
      continue;
    }
    if (segment.unanalyzable) throw new ShellAnalysisError(segment.unanalyzable);
    for (const sub of segment.subs ?? []) nested(sub, "posix");
    const set = assignments(segment.words, vars);
    if (set) {
      for (const [name, values] of set) {
        vars.set(name, values);
        if (segment.words[0] === "export" && GIT_CONFIG_ENV.test(name) && values[0] !== undefined)
          exported[name] = values[0];
      }
      continue;
    }
    const stdin = stdinOf(segment, segments[index - 1]);
    for (const line of substitute(segment.words, vars))
      visit(line, stdin, 0, segment.expands ?? []);
  }
  return found;
}

const LAUNCHERS = new Set([
  "npx",
  "bunx",
  "pnpx",
  "-y",
  "--yes",
  "pnpm",
  "dlx",
  "exec",
  "env",
  "sudo",
  "command",
]);
const WORKIT_BIN = /(?:^|[\\/])workit(?:\.exe)?$|^@workit-dev\/cli$/;
const WORKIT_PACKAGE = /^@workit-dev\/cli(?:@\S*)?$/;
const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);

/**
 * What a `workit check [flags] -- <cmd…>` (or `workit lock run -- <cmd…>`,
 * `workit run --bg [flags] -- <cmd…>`, also through `npx @workit-dev/cli`) runs: the script of `--shell`,
 * else the argv, and the `--cwd` it runs in (null: the shell's). Null for any
 * other command.
 */
export function workitCheckTail(
  words: readonly string[],
): (({ script: string } | { argv: string[] }) & { cwd: string | null }) | null {
  let at = 0;
  if (PACKAGE_RUNNERS.has(commandName(words[0]))) {
    at = words.findIndex((word, index) => index > 0 && !word.startsWith("-"));
    if (at < 0 || !WORKIT_PACKAGE.test(words[at])) return null;
  } else if (!/^workit(?:\.exe|\.cmd)?$/.test(commandName(words[0]))) return null;
  const { rest: args, cwd } = skipWorkitGlobals(words.slice(at + 1));
  if (args[0] !== "check" && args[0] !== "run" && !(args[0] === "lock" && args[1] === "run"))
    return null;
  const split = args.indexOf("--");
  const tail = split < 0 ? [] : args.slice(split + 1);
  if (!tail.length) return null;
  return args.slice(0, split).includes("--shell")
    ? { script: tail.join(" "), cwd }
    : { argv: tail, cwd };
}

const OUTPUT_FILTERS = new Set(["tail", "head", "grep"]);

/**
 * The one command `command` runs after its wrappers (env prefixes, `timeout`,
 * `nice`, `flock`, `bash -c '<one command>'`), or null when it is a chain,
 * pipe, redirect, substitution, group or heredoc anywhere (`shaped` allows
 * redirects and one trailing `| tail|head|grep` filter).
 */
export function simpleCommand(
  command: string,
  dialect: ShellDialect = "posix",
  depth = 0,
  shaped = false,
): string[] | null {
  let segments: Segment[];
  try {
    segments = segmentsOf(command, dialect);
  } catch {
    return null;
  }
  // `shaped`: output shaping around the one command is not a chain: any
  // redirects, and at most one trailing `| tail|head|grep …` filter.
  const filter = shaped && segments.length === 2 ? segments[1] : null;
  if (filter) {
    if (
      !segments[0].pipe ||
      !OUTPUT_FILTERS.has(commandName(filter.words[0])) ||
      filter.group ||
      filter.pipe ||
      filter.unanalyzable ||
      filter.subs?.length ||
      filter.stdin?.length
    )
      return null;
  } else if (segments.length !== 1) return null;
  const [segment] = segments;
  if (
    segment.group ||
    (segment.pipe && !filter) ||
    segment.unanalyzable ||
    (segment.redirects.length && !shaped) ||
    segment.subs?.length ||
    segment.stdin?.length
  )
    return null;
  const { words } = stripPrefixes(segment.words);
  const name = commandName(words[0]);
  if (!name || depth >= MAX_DEPTH) return null;
  if (SHELLS.has(name)) {
    const script = shellScript(words, undefined);
    return script ? simpleCommand(script, "posix", depth + 1) : null;
  }
  if (name === "-c" || name === "--command")
    return words[1] ? simpleCommand(words[1], "posix", depth + 1) : null;
  if (
    EVALS.has(name) ||
    POWERSHELLS.has(name) ||
    ["xargs", "find", "parallel", "script", "cmd", "source", "."].includes(name)
  )
    return null;
  return words;
}

/**
 * The arguments of every workit CLI invocation in a shell command: past env
 * assignments and package runners (`npx -y @workit-dev/cli …`), and
 * inside `bash -c '…'` scripts.
 */
export function workitInvocations(
  command: string,
  dialect: ShellDialect = "posix",
  depth = 0,
): string[][] {
  const found: string[][] = [];
  for (const { words } of segmentsOf(command, dialect)) {
    const at = words.findIndex((word) => !/^\w+\+?=/.test(word) && !LAUNCHERS.has(word));
    if (at < 0) continue;
    if (WORKIT_BIN.test(words[at])) {
      found.push(words.slice(at + 1));
      continue;
    }
    const shell = SHELLS.has(commandName(words[at]));
    const script = shell && words[at + 1] === "-c" ? words[at + 2] : undefined;
    if (depth < 3 && script !== undefined)
      found.push(...workitInvocations(script, "posix", depth + 1));
  }
  return found;
}

/** Workit's global options before the verb: `--json`, and these (`--name value` or `--name=value`). */
const WORKIT_GLOBAL = /^--(?:cwd|session|token|as)(=|$)/;

/**
 * An invocation's arguments without the global options before the verb and
 * without any `--cwd` before `--`, and the last `--cwd`. Like the CLI's
 * parseGlobals, `--cwd` counts anywhere before `--`, so `workit <verb> --cwd
 * <dir> …` (the form host allow rules match) runs in `<dir>` here too.
 */
export function skipWorkitGlobals(args: readonly string[]): {
  rest: string[];
  cwd: string | null;
} {
  let cwd: string | null = null;
  let at = 0;
  for (; at < args.length; at++) {
    const match = WORKIT_GLOBAL.exec(args[at]);
    if (match?.[1] === "=") {
      if (args[at].startsWith("--cwd=")) cwd = args[at].slice(6);
    } else if (match && args[at + 1] !== undefined) {
      if (args[at] === "--cwd") cwd = args[at + 1];
      at++;
    } else if (args[at] !== "--json") break;
  }
  const rest: string[] = [];
  for (; at < args.length; at++) {
    const arg = args[at];
    if (arg === "--") {
      rest.push(...args.slice(at));
      break;
    }
    if (arg.startsWith("--cwd=")) cwd = arg.slice("--cwd=".length);
    else if (arg === "--cwd" && args[at + 1] !== undefined) cwd = args[++at];
    else rest.push(arg);
  }
  return { rest, cwd };
}

/** What one raw invocation means for workit. */
export type RawAction =
  | { kind: "commit"; amend: boolean }
  | {
      kind: "push";
      /** Branches named by the refspecs; `null` stands for the current branch. */
      targets: Array<string | null>;
      /** Forced without a lease (`--force`, `-f`, `+refspec`). */
      blindForce: boolean;
      /** The remote named on the command line; null pushes to the default one. */
      remote: string | null;
      /** Tags named as `refs/tags/<t>` destinations (bare names are told apart later). */
      tags?: string[];
      /** `--tags`: every tag goes along. */
      allTags?: true;
      /** `--delete`/`-d`: the refspecs are deleted, not pushed. */
      deletes?: true;
      /** Names deleted by a colon refspec (`:chore/old`). */
      deleted?: string[];
      /** `--all`/`--branches`: every local branch. */
      allBranches?: true;
      /** `--mirror`: every ref, deletions included. */
      mirror?: true;
      /** No refspec: push.default and remote.<name>.push decide what goes. */
      implicit?: true;
      /** Glob refspecs (`refs/heads/*:refs/heads/*`), expanded against local refs. */
      globs?: Array<{ source: string; destination: string }>;
      /** `:` (or push.default=matching): every branch both sides have. */
      matching?: true;
      /** `--follow-tags`: the refs pushed (`HEAD` for none named), whose annotated tags go along. */
      followTags?: string[];
      /** `--receive-pack`/`--exec`: a command, not the URL, decides what is reached. */
      transport?: true;
    }
  | { kind: "merge"; forge: "gh" | "glab"; via?: "api"; repo?: string }
  | { kind: "pr-create"; forge: "gh" | "glab"; repo?: string }
  /** `gh pr edit|ready`, `glab mr update` (pr), `gh release create|edit|delete`, `glab release create`. */
  | {
      kind: "forge";
      forge: "gh" | "glab";
      grant: "pr" | "release";
      repo?: string;
    }
  | { kind: "pr-read"; forge: "gh" | "glab" }
  /**
   * `gh api`/`glab api` that creates, moves or deletes a ref on the forge (#1027):
   * `git/refs`, a branch rename, a commit onto a branch, GraphQL `createRef`.
   * `tag`/`branch`: what it may write (both when the call does not say); `ref` names it.
   */
  | {
      kind: "ref-write";
      forge: "gh" | "glab";
      tag: boolean;
      branch: boolean;
      ref?: string;
      repo?: string;
      /** It changes branch protection, rulesets or the default branch, not a ref. */
      setting?: true;
      /** A GraphQL body the hook cannot read (a file, a shell expansion): any mutation. */
      unread?: true;
    };

/** git push options that take the next word as their value. */
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);

type PushTarget = { name: string | null | undefined; tag?: string };

/** The destination of one push refspec: a branch, `null` for HEAD, undefined for another namespace. */
/** `$(git branch --show-current)` and its spellings: the current branch. */
const CURRENT_BRANCH =
  /^\$\(\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)\s*\)$/;

const pushDestination = (destination: string): PushTarget => {
  if (destination === "HEAD" || destination === "@" || CURRENT_BRANCH.test(destination))
    return { name: null };
  if (destination.startsWith("refs/heads/")) return { name: destination.slice(11) };
  if (destination.startsWith("refs/tags/")) return { name: undefined, tag: destination.slice(10) };
  if (destination.startsWith("refs/")) return { name: undefined };
  return { name: destination };
};

/** The parts of a push the refspecs name (`[+]<src>[:<dst>]`). */
const pushRefspecs = (specs: readonly string[]) => {
  let force = false;
  let matching = false;
  const targets: Array<string | null> = [];
  const sources: string[] = [];
  const tags: string[] = [];
  const deleted: string[] = [];
  const globs: Array<{ source: string; destination: string }> = [];
  for (const raw of specs) {
    if (raw.startsWith("+")) force = true;
    const spec = raw.replace(/^\+/, "");
    if (spec.startsWith("^")) continue;
    if (spec === ":") {
      matching = true;
      continue;
    }
    const colon = spec.indexOf(":");
    const source = colon >= 0 ? spec.slice(0, colon) : spec;
    const destination = colon >= 0 ? spec.slice(colon + 1) : spec;
    if (!destination) continue;
    if (source) sources.push(CURRENT_BRANCH.test(source) ? "HEAD" : source);
    if (destination.includes("*")) {
      globs.push({ source, destination });
      continue;
    }
    const { name, tag } = pushDestination(destination);
    if (tag !== undefined) tags.push(tag);
    if (name === undefined) continue;
    targets.push(name);
    if (colon === 0 && name !== null) deleted.push(name);
  }
  return { force, matching, targets, sources, tags, deleted, globs };
};

/** `arg` is `option` or an abbreviation git takes for it, `shortest` or longer (`--tag`). */
const abbreviates = (arg: string, option: string, shortest: string): boolean =>
  arg.startsWith(shortest) && option.startsWith(arg);

export const pushAction = (args: string[]): RawAction | null => {
  let force = false;
  let lease = false;
  let wholesale = false;
  let allTags = false;
  let deletes = false;
  let allBranches = false;
  let mirror = false;
  let followTags = false;
  let transport = false;
  let remote: string | null = null;
  // The last of --dry-run (or an abbreviation, or -n) and --no-dry-run wins.
  let dryRun = false;
  const positionals: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (/^--dr(?:y(?:-(?:r(?:un?)?)?)?)?$/.test(arg) || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg))
      dryRun = true;
    else if (/^--no-dr(?:y(?:-(?:r(?:un?)?)?)?)?$/.test(arg)) dryRun = false;
    else if (arg === "--repo") remote = args[++index] ?? null;
    else if (arg.startsWith("--repo=")) remote = arg.slice("--repo=".length);
    else if (/^--(?:receive-pack|exec)(?:=|$)/.test(arg)) {
      transport = true;
      if (!arg.includes("=")) index++;
    } else if (PUSH_VALUE_OPTIONS.has(arg)) index++;
    else if (abbreviates(arg, "--follow-tags", "--fol")) followTags = true;
    else if (arg === "--no-follow-tags") followTags = false;
    else if (arg === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg)) force = true;
    else if (arg.startsWith("--force-with-lease") || arg === "--force-if-includes") lease = true;
    else if (arg === "--delete" || arg === "-d") deletes = true;
    else if (abbreviates(arg, "--tags", "--ta")) allTags = wholesale = true;
    else if (arg === "--all" || arg === "--branches") allBranches = wholesale = true;
    else if (abbreviates(arg, "--mirror", "--m")) mirror = wholesale = true;
    else if (!arg.startsWith("-")) positionals.push(arg);
  }
  if (dryRun) return null;
  // `--repo` names the remote; positionals are then all refspecs.
  const specs = remote === null ? positionals.slice(1) : positionals;
  remote ??= positionals[0] ?? null;
  const parsed = pushRefspecs(specs);
  // No refspec pushes what push.default says (the current branch by default).
  const implicit = specs.length === 0 && !wholesale;
  if (implicit) parsed.targets.push(null);
  return {
    kind: "push",
    targets: parsed.targets,
    blindForce: (force || parsed.force) && !lease,
    remote,
    ...(parsed.tags.length ? { tags: parsed.tags } : {}),
    ...(allTags ? { allTags: true as const } : {}),
    ...(deletes ? { deletes: true as const } : {}),
    ...(parsed.deleted.length ? { deleted: parsed.deleted } : {}),
    ...(allBranches ? { allBranches: true as const } : {}),
    ...(mirror ? { mirror: true as const } : {}),
    ...(implicit ? { implicit: true as const } : {}),
    ...(parsed.globs.length ? { globs: parsed.globs } : {}),
    ...(parsed.matching ? { matching: true as const } : {}),
    ...(followTags ? { followTags: implicit ? ["HEAD"] : parsed.sources } : {}),
    ...(transport ? { transport: true as const } : {}),
  };
};

/** Options whose next word is their value (never an option or subcommand). */
const VALUE_OPTIONS: Record<RawInvocation["tool"], ReadonlySet<string>> = {
  git: new Set([
    "-m",
    "--message",
    "-F",
    "--file",
    "-C",
    "-c",
    "--reuse-message",
    "--reedit-message",
    "--author",
    "--date",
    "--trailer",
    "-t",
    "--template",
    "--cleanup",
    "--fixup",
    "--squash",
    "-o",
    "--push-option",
    "--repo",
    "--receive-pack",
    "--exec",
  ]),
  gh: new Set(
    ["-b", "--body", "-F", "--body-file", "-t", "--title", "--subject", "-A", "--author-email"]
      .concat(["-B", "--base", "-H", "--head", "-l", "--label", "-a", "--assignee"])
      .concat(["-r", "--reviewer", "-m", "--milestone", "-p", "--project", "-T", "--template"])
      .concat(["--match-head-commit", "-R", "--repo"]),
  ),
  glab: new Set(
    ["-m", "--message", "--squash-message", "--sha", "-t", "--title", "-d", "--description"]
      .concat(["-b", "--target-branch", "-s", "--source-branch", "-l", "--label"])
      .concat(["-a", "--assignee", "--reviewer", "-R", "--repo"]),
  ),
};

/**
 * A help request: `help` as the subcommand (`git help push`, `gh pr help`),
 * or `--help`/`-h` where an option can stand, never as an option's value
 * (`git commit -m help` is a commit).
 */
const asksHelp = (invocation: RawInvocation): boolean => {
  const { tool, args } = invocation;
  if (args[0] === "help" || (tool !== "git" && args[1] === "help")) return true;
  const values = VALUE_OPTIONS[tool];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h") return true;
    if (values.has(arg)) index++;
  }
  return false;
};

/** `gh api`/`glab api` options that take a value, long and short. */
const API_VALUES = new Set(
  ["--method", "--header", "--raw-field", "--field", "--jq", "--template", "--input"].concat([
    "--hostname",
    "--preview",
    "--cache",
    "--output",
  ]),
);
const API_SHORT_VALUES = "XHfFqtp";
const API_FIELDS = new Set(["-f", "-F", "--raw-field", "--field"]);
/** REST merges: a PR (`pulls/<n>/merge`), a branch into another (`merges`), an MR. */
const API_MERGE = {
  gh: /(?:^|\/)(?:pulls\/[^/?#]+\/merge|merges)\/?$/i,
  glab: /(?:^|\/)merge_requests\/[^/?#]+\/merge\/?$/i,
};
/** GraphQL mutations that merge. */
const GRAPHQL_MERGE =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge|mergeBranch|mergeRequestAccept)\b/;

/** A GitHub repository in a REST path: `repos/OWNER/REPO` or `repositories/<id>`. */
const GH_REPO_PATH = String.raw`(?:^|\/)(?:repos\/[^/]+\/[^/]+|repositories\/[^/]+)`;
const ghPath = (rest: string) => new RegExp(`${GH_REPO_PATH}\\/${rest}(?:\\/|$)`, "i");

type RefShape = "ref" | "branch" | "tag";
/** A GraphQL field called with arguments: its name, then ignored tokens (spaces, commas, comments), then `(`. */
const called = (names: string) =>
  new RegExp(String.raw`\b(?:${names})(?:[\s,\uFEFF]|#[^\n\r]*[\n\r])*\(`);
/**
 * GraphQL mutations (called with arguments, so a name in a string is not one)
 * that write refs, by what they write: GitHub `createRef`, `updateRef(s)`,
 * `deleteRef` (the ref they name), `createCommitOnBranch`, `createLinkedBranch`;
 * GitLab `createBranch`, `branchDelete`, `commitCreate`, `tagCreate`, `tagDelete`.
 */
const GRAPHQL_REF: Array<[RegExp, RefShape]> = [
  [called("createRef|updateRefs?|deleteRef"), "ref"],
  [
    called("createCommitOnBranch|createLinkedBranch|createBranch|branchDelete|commitCreate"),
    "branch",
  ],
  [called("tagCreate|tagDelete"), "tag"],
];
/** GraphQL mutations that change branch protection or rulesets (GitHub, GitLab). */
const GRAPHQL_SETTING = called(
  "(?:create|update|delete)(?:BranchProtectionRule|RepositoryRuleset)|branchRule(?:Create|Update|Delete)",
);
/**
 * REST writes onto refs, with what they write: gh `git/refs[/<ref>]`, a
 * branch rename, `merge-upstream` and `contents` (a commit onto a branch);
 * glab `repository/branches|merged_branches|tags|files`, a new commit and a
 * cherry-pick or revert onto a branch (`repository/commits[/<sha>/cherry_pick]`).
 */
const API_REF: Record<"gh" | "glab", Array<[RegExp, RefShape]>> = {
  gh: [
    [ghPath(String.raw`git\/refs?`), "ref"],
    [ghPath(String.raw`(?:branches\/.+\/rename|merge-upstream|contents)`), "branch"],
  ],
  glab: [
    [/(?:^|\/)repository\/tags(?:\/|$)/i, "tag"],
    [/(?:^|\/)repository\/(?:branches|merged_branches|files|submodules)(?:\/|$)/i, "branch"],
    [/(?:^|\/)repository\/commits(?:\/[^/]+\/(?:cherry_pick|revert))?\/?$/i, "branch"],
  ],
};
/**
 * REST writes onto branch protection (#1027): gh `branches/<b>/protection[/…]`,
 * tag protection, rulesets and deployment branch policies; glab
 * `protected_branches|protected_tags` (project or group) and the push rule.
 */
const API_SETTING: Record<"gh" | "glab", RegExp[]> = {
  gh: [
    ghPath(String.raw`(?:branches\/.+|tags)\/protection`),
    ghPath("rulesets"),
    ghPath(String.raw`environments\/[^/]+\/deployment-branch-policies`),
    /(?:^|\/)orgs\/[^/]+\/rulesets(?:\/|$)/i,
  ],
  glab: [
    /(?:^|\/)(?:projects|groups)\/[^/]+\/protected_(?:branches|tags)(?:\/|$)/i,
    /(?:^|\/)projects\/[^/]+\/push_rule(?:\/|$)/i,
  ],
};
/** The repository itself, whose `default_branch` a PATCH (gh) or PUT (glab) sets. */
const API_REPOSITORY: Record<"gh" | "glab", RegExp> = {
  gh: new RegExp(`${GH_REPO_PATH}\\/?$`, "i"),
  glab: /(?:^|\/)projects\/[^/]+\/?$/i,
};

/** A ref named so plainly that it is the one written: no expansion, escape or encoding. */
const PLAIN_REF = /^refs\/(?:heads|tags)\/(?!.*\.\.)[^\s$`\\%]+$/;

/** The ref mutations that name a ref by id (`refId`), so no text says which they write. */
const BY_ID = called("updateRefs?|deleteRef");

/**
 * The refs a GraphQL document's `createRef` calls name, each by the one
 * string literal its `name:` argument holds; null when any call names it
 * otherwise (a variable, none, several) or the text cannot be read plainly
 * (an escape, a block string). Comments and strings are skipped, so a
 * `refs/…` in a comment, another field or another call never counts.
 */
const createdRefs = (query: string): string[] | null => {
  if (/[\\$]|"""/.test(query)) return null;
  const tokens = query.match(/#[^\n\r]*|"[^"\n\r]*"|[_A-Za-z]\w*|[^\s,\uFEFF]/g) ?? [];
  const named: string[] = [];
  for (let at = 0; at < tokens.length; at++) {
    if (tokens[at] !== "createRef") continue;
    const args = tokens.slice(at + 1).filter((token) => !token.startsWith("#"));
    if (args[0] !== "(") continue;
    let depth = 0;
    const names: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const token = args[index];
      if (token === "(" || token === "{" || token === "[") depth++;
      else if (token === ")" || token === "}" || token === "]") {
        if (--depth === 0) break;
      } else if (token === "name" && args[index + 1] === ":") names.push(args[index + 2] ?? "");
    }
    if (depth !== 0 || names.length !== 1 || !names[0].startsWith('"')) return null;
    named.push(names[0].slice(1, -1));
  }
  return named;
};

/**
 * A GraphQL document that can only read, whatever a shell expansion in it
 * holds: it opens with an anonymous query (`{` or `query (`/`query {`) and
 * names no mutation or subscription. An anonymous operation must be the
 * document's only one, so nothing expanded later in it can add a write.
 */
const provablyRead = (query: string): boolean =>
  /^[\s,\uFEFF]*(?:\{|query[\s,\uFEFF]*[({])/.test(query) &&
  !/\b(?:mutation|subscription)\b/.test(query);

/**
 * What a ref write may write. A `ref` shape writes the refs it names, read
 * only when certain (`certain`): every `refs/heads/…` makes it a branch
 * write, every `refs/tags/…` a tag write. Uncertain (an expansion, a file
 * or stdin body, a ref of another kind), it is both. `ref` names it when certain.
 */
const refWrite = (
  forge: "gh" | "glab",
  shapes: ReadonlySet<RefShape>,
  named: readonly string[],
  certain: boolean,
): Extract<RawAction, { kind: "ref-write" }> => {
  const sure = certain && named.length > 0 && named.every((ref) => PLAIN_REF.test(ref));
  const tags = !sure || named.some((ref) => ref.startsWith("refs/tags/"));
  const heads = !sure || named.some((ref) => ref.startsWith("refs/heads/"));
  const ref = shapes.has("ref");
  return {
    kind: "ref-write",
    forge,
    tag: shapes.has("tag") || (ref && tags),
    branch: shapes.has("branch") || (ref && heads),
    ...(ref && sure ? { ref: named[0] } : {}),
  };
};

/** The ref a REST ref write names: in the path (`git/refs/heads/x`), else its one `ref=` field. */
const restRef = (
  route: string,
  fields: readonly string[],
  readable: boolean,
): { named: string[]; certain: boolean } => {
  const inPath = /\/git\/refs?\/(.+)$/i.exec(route)?.[1];
  if (inPath) return { named: [`refs/${inPath}`], certain: true };
  const refs = fields.filter((field) => field.startsWith("ref=")).map((field) => field.slice(4));
  // One literal `ref=` and no other field naming a ref: anything else could hide the real one.
  const mentions = fields.filter((field) => /refs\//.test(field)).length;
  return { named: refs, certain: readable && refs.length === 1 && mentions === 1 };
};

/** An endpoint as the forge routes it: no query or fragment, unreserved `%XX` decoded. */
const routeOf = (endpoint: string): string =>
  endpoint
    .replace(/(?<!:)\/{2,}/g, "/")
    .replace(/[?#][\s\S]*$/, "")
    .replace(/%([\da-f]{2})/gi, (escape, hex: string) => {
      const char = String.fromCodePoint(Number.parseInt(hex, 16));
      return /[\w.~-]/.test(char) ? char : escape;
    });

/**
 * `gh api`/`glab api` that merges or writes refs: a write (any method but
 * GET/HEAD; fields or `--input` without `-X` make it a POST) to a merge, ref
 * or branch-protection endpoint, or a GraphQL mutation that does one. Options
 * are read wherever they stand; a help flag does not excuse a write (it can be
 * another option's value).
 */
const apiAction = (
  tool: "gh" | "glab",
  args: string[],
  stdin?: string,
  expanded: RawInvocation["expanded"] = [],
): RawAction | null => {
  const request = { method: null as string | null, body: false, input: false, unread: false };
  let endpoint: string | null = null;
  let endpointAt = -1;
  const values: string[] = [];
  const fields: string[] = [];
  /** GraphQL documents (`query` fields) and whether the hook reads them as they run. */
  const queries: Array<{ text: string; read: boolean }> = [];
  /**
   * A field, as `key=value`: a `query` one is a GraphQL document, read only
   * when nothing the shell expands can change it into a write. Words another
   * command builds (`xargs -I{}`) can change any of it.
   */
  const field = (value: string, expands: boolean) => {
    fields.push(value);
    values.push(value);
    if (!value.startsWith("query=")) return;
    const text = value.slice(6);
    const read = expanded !== "all" && (!(expands && /[$`]/.test(text)) || provablyRead(text));
    queries.push({ text, read });
  };
  /**
   * A body read from stdin: a JSON object (`--input -`, escapes decoded), else
   * one field's raw text. Its quoting is unknown, so a `$` or backtick in it
   * may be the shell's.
   */
  const fromStdin = (name: string, value: string, text: string) => {
    if (name !== "--input") {
      if (text.includes("\\")) request.unread = true;
      return field(`${value.slice(0, value.indexOf("=") + 1)}${text}`, true);
    }
    values.push(text);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      request.unread = true;
      return;
    }
    const strings = (each: unknown): string[] =>
      typeof each === "string"
        ? [each]
        : each && typeof each === "object"
          ? Object.entries(each).flatMap(([key, inner]) => [key, ...strings(inner)])
          : [];
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      values.push(...strings(body));
      return;
    }
    for (const [key, inner] of Object.entries(body)) {
      if (typeof inner === "string") field(`${key}=${inner}`, true);
      else values.push(key, ...strings(inner));
    }
  };
  const take = (name: string, value: string, at: number) => {
    const expands = expanded === "all" || expanded.includes(at);
    if (name === "-X" || name === "--method") request.method = value.toUpperCase();
    if (API_FIELDS.has(name) || name === "--input") request.body = true;
    if (name === "--input") request.input = true;
    // `-F query=@-`, `--input -`: the value is read from stdin.
    const piped =
      name === "--input"
        ? value === "-"
        : /^(?:-F|--field)$/.test(name) && /^[^=]*=@-$/.test(value);
    if (piped && stdin !== undefined) {
      values.push(value);
      return fromStdin(name, value, stdin);
    }
    if (API_FIELDS.has(name)) field(value, expands);
    else values.push(value);
    // A body the hook cannot read: `--input <file>`, a typed field from a file, stdin it does not see.
    const file = name === "--input" || (/^(?:-F|--field)$/.test(name) && /^[^=]*=@/.test(value));
    if (file) request.unread = true;
  };
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      if (endpoint === null) [endpoint, endpointAt] = [args[index + 1] ?? null, index + 1];
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      if (API_VALUES.has(name))
        take(name, eq > 0 ? arg.slice(eq + 1) : (args[++index] ?? ""), index);
    } else if (arg.startsWith("-") && arg.length > 1) {
      // A cluster of short flags; the first one that takes a value ends it.
      for (let at = 1; at < arg.length; at++) {
        if (!API_SHORT_VALUES.includes(arg[at])) continue;
        take(`-${arg[at]}`, at + 1 < arg.length ? arg.slice(at + 1) : (args[++index] ?? ""), index);
        break;
      }
    } else if (endpoint === null) [endpoint, endpointAt] = [arg, index];
  }
  if (!endpoint) return null;
  // Query parameters are fields too (`repos/o/r?default_branch=dev`, `graphql?query=…`).
  const atEndpoint = expanded === "all" || expanded.includes(endpointAt);
  for (const pair of /[?]([^#]*)/.exec(endpoint)?.[1].split("&") ?? []) {
    let decoded = pair;
    try {
      decoded = decodeURIComponent(pair.replaceAll("+", " "));
    } catch {
      request.unread = true;
    }
    field(decoded, atEndpoint);
    // A ref named there could be the one written: the ref is not read plainly.
    if (/refs\//i.test(decoded)) request.input = true;
  }
  const route = routeOf(endpoint);
  const merge = { kind: "merge" as const, forge: tool, via: "api" as const };
  const setting = {
    kind: "ref-write" as const,
    forge: tool,
    tag: false,
    branch: true,
    setting: true as const,
  };
  if (/(?:^|\/)graphql\/?$/i.test(route)) {
    // A document the hook cannot read may hold any mutation: a merge, a ref or a setting write.
    if (request.unread || queries.some((query) => !query.read))
      return { kind: "ref-write", forge: tool, tag: true, branch: true, unread: true };
    if (values.some((value) => GRAPHQL_MERGE.test(value))) return merge;
    if (values.some((value) => GRAPHQL_SETTING.test(value))) return setting;
    const shapes = new Set(
      GRAPHQL_REF.filter(([pattern]) => values.some((value) => pattern.test(value))).map(
        ([, shape]) => shape,
      ),
    );
    if (!shapes.size) return null;
    // Only `createRef`'s own `name:` says what it writes; `deleteRef`/`updateRef` take an id.
    const created = queries.map((query) => createdRefs(query.text));
    const certain =
      !values.some((value) => BY_ID.test(value)) && created.every((named) => named !== null);
    return refWrite(
      tool,
      shapes,
      created.flatMap((named) => named ?? []),
      certain,
    );
  }
  const verb = request.method ?? (request.body ? "POST" : "GET");
  if (verb === "GET" || verb === "HEAD") return null;
  // The repository the path names: gh `repos/OWNER/REPO` ({owner} placeholders
  // are the checkout's; a `repositories/<id>` is unknown), glab `projects/<url-encoded path or id>`.
  const named =
    tool === "gh"
      ? (/(?:^|\/)repos\/([^/{]+\/[^/{]+)(?:\/|$)/i.exec(route)?.[1] ??
        (/(?:^|\/)repositories\/[^/]+(?:\/|$)/i.test(route) ? "?" : undefined))
      : /(?:^|\/)projects\/([^/]+)(?:\/|$)/i.exec(route)?.[1];
  let repo: string | undefined;
  try {
    repo = named === undefined ? undefined : decodeURIComponent(named) || "?";
  } catch {
    repo = "?";
  }
  const at = repo === undefined ? {} : { repo };
  if (API_MERGE[tool].test(route)) return { ...merge, ...at };
  // The default branch: named in the body, or a body the hook cannot read whole.
  const defaultBranch =
    API_REPOSITORY[tool].test(route) &&
    (request.unread || values.some((value) => /default_branch/.test(value)));
  if (defaultBranch || API_SETTING[tool].some((pattern) => pattern.test(route)))
    return { ...setting, ...at };
  const shape = API_REF[tool].find(([pattern]) => pattern.test(route))?.[1];
  if (shape) {
    const { named: refs, certain } = restRef(route, fields, !request.unread && !request.input);
    return { ...refWrite(tool, new Set([shape]), refs, certain), ...at };
  }
  const grant = /\/releases(?:\/|$)/i.test(route)
    ? "release"
    : (tool === "gh" ? /\/pulls(?:\/\d+)?\/?$/i : /\/merge_requests(?:\/\d+)?\/?$/i).test(route)
      ? "pr"
      : null;
  return grant ? { kind: "forge", forge: tool, grant, ...at } : null;
};

/** `git subtree push --prefix=<dir> <remote> <branch>`: a push of `<branch>` to `<remote>`. */
const subtreePush = (args: string[]): RawAction | null => {
  const positionals: string[] = [];
  for (let index = 2; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-P" || arg === "--prefix" || arg === "-m" || arg === "--message") index++;
    else if (!arg.startsWith("-")) positionals.push(arg);
  }
  const [remote, branch] = positionals;
  return remote && branch ? pushAction(["push", remote, `HEAD:refs/heads/${branch}`]) : null;
};

/** The workit meaning of one invocation; null for read-only, help or unrelated ones. */
export function rawAction(invocation: RawInvocation): RawAction | null {
  const args = invocation.args;
  if (invocation.tool !== "git" && args[0] === "api")
    return apiAction(invocation.tool, args, invocation.stdin, invocation.expanded);
  if (asksHelp(invocation)) return null;
  const [first] = args;
  if (invocation.tool === "git") {
    const second = args[1];
    if (first === "commit")
      return args.includes("--dry-run")
        ? null
        : { kind: "commit", amend: args.includes("--amend") };
    if (first === "push") return pushAction(args);
    // `git send-pack <remote> <refspec>…` pushes like `git push`.
    if (first === "send-pack")
      return pushAction([
        "push",
        ...args.slice(1).filter((arg) => arg !== "--stdin"),
        ...(args.includes("--stdin") ? (invocation.stdin ?? "").split(/\s+/).filter(Boolean) : []),
      ]);
    if (first === "subtree" && second === "push") return subtreePush(args);
    return null;
  }
  const forge = invocation.tool;
  const noun = forge === "gh" ? "pr" : "mr";
  if (first !== noun && first !== "release") return null;
  // The verb stands after any options (`gh pr -R o/r merge 1`).
  const values = VALUE_OPTIONS[forge];
  let second: string | undefined;
  let repo: string | undefined;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-R" || arg === "--repo") repo = args[++index];
    else if (/^(?:--repo=|-R)/.test(arg)) repo = arg.replace(/^(?:--repo|-R)=?/, "");
    else if (values.has(arg)) index++;
    else if (!arg.startsWith("-")) second ??= arg;
  }
  const named = repo === undefined ? {} : { repo };
  if (first === "release")
    return (forge === "gh" ? ["create", "edit", "delete"] : ["create"]).includes(second ?? "")
      ? { kind: "forge", forge, grant: "release", ...named }
      : null;
  if (second === "merge") return { kind: "merge", forge, ...named };
  if (second === "create") return { kind: "pr-create", forge, ...named };
  if ((forge === "gh" ? ["edit", "ready"] : ["update"]).includes(second ?? ""))
    return { kind: "forge", forge, grant: "pr", ...named };
  if (["view", "checks", "status", "ci", "list"].includes(second ?? ""))
    return { kind: "pr-read", forge };
  return null;
}

// ---------------------------------------------------------------------------
// repository facts (filesystem only)

type Repo = { location: StoreLocation; dir: string; branch: string | null };

const repoAt = (dir: string): Repo | null => {
  const location = resolveStore(dir);
  if (location instanceof Error || !location.shared) return null;
  return { location, dir, branch: resolveTaskKey(dir, location).branch };
};

/** A repository Workit manages: it has a Workit store, or workspaces.json matches it. */
const isWorkitWorkspace = (repo: Repo): boolean => {
  if (fs.existsSync(repo.location.dir)) return true;
  try {
    return resolveRuntimeWorkspaceVcs(repo.location.top ?? repo.dir) !== null;
  } catch {
    return false;
  }
};

/** Protected by the branch policy, or the workspace's default target. */
export const guardedBranch = (dir: string, branch: string): boolean => {
  try {
    const policy = resolveBranchPolicyFor(dir);
    return (
      policy.protected.has(branch.toLowerCase()) ||
      policy.defaultTargetBranch.toLowerCase() === branch.toLowerCase()
    );
  } catch {
    return false;
  }
};

/** HEAD's commit read from the git dir (loose or packed ref), or null. */
const headSha = (repo: Repo): string | null => {
  const git = repo.location.git;
  if (!git || git.reftable) return null;
  try {
    const head = fs.readFileSync(path.join(git.gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40,64}$/.test(head)) return head;
    const ref = /^ref: (refs\/.+)$/.exec(head)?.[1];
    if (!ref) return null;
    const common = path.dirname(repo.location.dir);
    try {
      return fs.readFileSync(path.join(common, ref), "utf8").trim() || null;
    } catch {}
    const packed = fs.readFileSync(path.join(common, "packed-refs"), "utf8");
    return (
      new RegExp(`^([0-9a-f]{40,64}) ${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").exec(
        packed,
      )?.[1] ?? null
    );
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// git configuration (one `git config --list` per directory and command line)

type GitConfig = Map<string, string[]>;
/** Configuration read once per hook call, keyed by directory and replayed options. */
type ConfigCache = Map<string, GitConfig>;

/**
 * The configuration an invocation runs under in `dir`, its `-c`/
 * `--config-env`/`--git-dir` options and GIT_CONFIG_* assignments
 * replayed. Reading config runs nothing. Empty on any failure.
 */
const gitConfig = (dir: string, invocation: RawInvocation, cache: ConfigCache): GitConfig => {
  const key = JSON.stringify([dir, invocation.config ?? [], invocation.env ?? {}]);
  const cached = cache.get(key);
  if (cached) return cached;
  const config: GitConfig = new Map();
  const listed = spawnSync("git", [...(invocation.config ?? []), "config", "-z", "--list"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
    env: {
      ...process.env,
      ...invocation.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
  for (const entry of (listed.status === 0 ? listed.stdout : "").split("\0")) {
    if (!entry) continue;
    const newline = entry.indexOf("\n");
    const name = newline < 0 ? entry : entry.slice(0, newline);
    config.set(name, [
      ...(config.get(name) ?? []),
      newline < 0 ? "true" : entry.slice(newline + 1),
    ]);
  }
  cache.set(key, config);
  return config;
};

const configValue = (config: GitConfig, key: string) => config.get(key)?.at(-1);

/** git's own commands (`git --list-cmds=main`): an alias never shadows one. */
const GIT_COMMANDS = new Set(
  (
    "add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr " +
    "check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick " +
    "citool clean clone column commit commit-graph commit-tree config count-objects credential " +
    "daemon describe diagnose diff diff-files diff-index diff-tree difftool fast-export " +
    "fast-import fetch fetch-pack filter-branch fmt-merge-msg for-each-ref for-each-repo " +
    "format-patch fsck gc get-tar-commit-id grep gui hash-object help hook index-pack init " +
    "instaweb interpret-trailers lfs log ls-files ls-remote ls-tree mailinfo mailsplit " +
    "maintenance merge merge-base merge-file merge-index merge-tree mergetool mktag mktree " +
    "multi-pack-index mv name-rev notes pack-objects pack-refs patch-id prune pull push " +
    "range-diff read-tree rebase reflog remote repack replace request-pull rerere reset " +
    "restore rev-list rev-parse revert rm send-email shortlog show show-branch show-ref " +
    "sparse-checkout stage stash status stripspace submodule subtree switch symbolic-ref tag " +
    "update-index update-ref var verify-commit verify-pack verify-tag version whatchanged " +
    "worktree write-tree"
  ).split(" "),
);

/** The commands workit judges: what help.autocorrect may turn a typo into. */
const JUDGED_COMMANDS = [
  "push",
  "commit",
  "switch",
  "checkout",
  "branch",
  "worktree",
  "stash",
  "update-ref",
  "symbolic-ref",
  "fetch",
  "pull",
  "subtree",
];

/** Edits between two words, a swap of neighbours counting as one (git's typos). */
const editDistance = (a: string, b: string): number => {
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        previous[j] + 1,
        row[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    [before, previous] = [previous, row];
  }
  return previous[b.length];
};

/** With help.autocorrect set to run, the judged command a typo runs as (unique and within 2 edits). */
const autocorrected = (name: string, config: GitConfig): string | null => {
  const setting = (configValue(config, "help.autocorrect") ?? "0").toLowerCase();
  if (setting !== "immediate" && !/^-?[1-9]\d*$/.test(setting)) return null;
  let best: string | null = null;
  let bestDistance = 3;
  let tie = false;
  for (const command of JUDGED_COMMANDS) {
    const distance = editDistance(name, command);
    if (distance < bestDistance) [best, bestDistance, tie] = [command, distance, false];
    else if (distance === bestDistance) tie = true;
  }
  return tie ? null : best;
};

const shellQuote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

/** A `!` alias's `$1`…`$9`, `$@` and `$*` with the arguments git hands it. */
const positional = (script: string, args: readonly string[]): string => {
  const word = (arg: string) => (/^[\w./@+:=-]+$/.test(arg) ? arg : shellQuote(arg));
  return script
    .replace(/\$\{?([1-9])\}?/g, (_, n: string) => word(args[Number(n) - 1] ?? ""))
    .replace(/\$\{?[@*]\}?/g, args.map(word).join(" "));
};

/**
 * A git invocation as git runs it once its alias is resolved: aliases from
 * the repository and user config, `-c alias.x=…` and GIT_CONFIG_* all count,
 * and expand recursively. A `!` alias is a shell script, read like any
 * other command line. With help.autocorrect set to run, a near-miss of a
 * judged command runs as that command. git's own commands spawn nothing.
 */
export const expandGitAliases = (
  root: string,
  invocation: RawInvocation,
  cache: ConfigCache = new Map(),
  depth = 0,
): RawInvocation[] => {
  const sub = invocation.args[0];
  if (
    invocation.tool !== "git" ||
    invocation.dir === undefined ||
    !sub ||
    sub.startsWith("-") ||
    GIT_COMMANDS.has(sub) ||
    depth >= MAX_DEPTH
  )
    return [invocation];
  const dir = path.resolve(root, invocation.dir ?? ".");
  if (!fs.existsSync(dir)) return [invocation];
  const config = gitConfig(dir, invocation, cache);
  const alias = configValue(config, `alias.${sub.toLowerCase()}`);
  if (alias === undefined) {
    const corrected = autocorrected(sub, config);
    return corrected
      ? [{ ...invocation, args: [corrected, ...invocation.args.slice(1)] }]
      : [invocation];
  }
  const rest = invocation.args.slice(1);
  const expanded = alias.startsWith("!")
    ? // A shell alias inherits the outer -c options and environment.
      rawInvocations([positional(alias.slice(1), rest), ...rest.map(shellQuote)].join(" ")).map(
        (inner) => ({
          ...inner,
          dir: rebase(invocation.dir, inner.dir),
          ...(inner.tool === "git" && (invocation.config || inner.config)
            ? { config: [...(invocation.config ?? []), ...(inner.config ?? [])] }
            : {}),
          ...(inner.tool === "git" && (invocation.env || inner.env)
            ? { env: { ...invocation.env, ...inner.env } }
            : {}),
        }),
      )
    : [
        gitInvocation(
          [...(segmentsOf(alias)[0]?.words ?? []), ...rest],
          invocation.dir,
          invocation.env,
          invocation.stdin,
          invocation.config,
        ),
      ];
  return expanded.flatMap((inner) => expandGitAliases(root, inner, cache, depth + 1));
};

/** A remote URL in a comparable form: no scheme, credentials, port, trailing `/` or `.git`. */
const normalizedUrl = (url: string, dir: string): string => {
  const trimmed = url.trim();
  if (/^file:\/\//i.test(trimmed))
    return path
      .resolve(dir, trimmed.slice(7))
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(trimmed);
  const scp = !scheme && /^(?:[^@/\\]+@)?[^/\\:]{2,}:/.test(trimmed);
  // A local path keeps its case.
  if (!scheme && !scp)
    return path
      .resolve(dir, trimmed)
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
  const value = scheme
    ? trimmed
        .slice(scheme[0].length)
        .replace(/^[^@/]*@/, "")
        .replace(/^([^/:]+):\d+(?=\/)/, "$1")
    : trimmed.replace(/^[^@/]*@/, "").replace(":", "/");
  // A forge ignores case, doubled slashes and `www.` (`git@host:/Owner/Repo`).
  return value
    .toLowerCase()
    .replace(/\/{2,}/g, "/")
    .replace(/^www\./, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
};

/** `url.<base>.<kind>` (`pushinsteadof` or `insteadof`): the longest matching prefix rewritten, else null. */
const rewrite = (url: string, config: GitConfig, kind: string): string | null => {
  let best: { base: string; prefix: string } | null = null;
  for (const [key, prefixes] of config) {
    if (!key.startsWith("url.") || !key.endsWith(`.${kind}`)) continue;
    const base = key.slice(4, -(kind.length + 1));
    for (const prefix of prefixes)
      if (url.startsWith(prefix) && prefix.length > (best?.prefix.length ?? -1))
        best = { base, prefix };
  }
  return best ? best.base + url.slice(best.prefix.length) : null;
};

/** Where a push to one URL goes: `pushInsteadOf`, else `insteadOf`. */
const rewrittenUrl = (url: string, config: GitConfig): string =>
  rewrite(url, config, "pushinsteadof") ?? rewrite(url, config, "insteadof") ?? url;

/**
 * A remote's push URLs as `git remote get-url --push --all` prints them (the forge
 * verbs' `pushUrls`): each `pushurl` through `insteadOf`; without one, the `url`s
 * `pushInsteadOf` rewrites, else every `url` through `insteadOf`. A name that is no
 * remote is a URL.
 */
const pushUrlsOf = (config: GitConfig, remote: string): string[] => {
  const pushurls = config.get(`remote.${remote}.pushurl`) ?? [];
  if (pushurls.length) return pushurls.map((url) => rewrite(url, config, "insteadof") ?? url);
  const urls = config.get(`remote.${remote}.url`) ?? [remote];
  const aliased = urls.flatMap((url) => rewrite(url, config, "pushinsteadof") ?? []);
  return aliased.length ? aliased : urls.map((url) => rewrite(url, config, "insteadof") ?? url);
};

/** A configured remote's single push URL, or null (no such remote, or several URLs). */
const singlePushUrl = (config: GitConfig, remote: string): string | null => {
  if (!config.has(`remote.${remote}.url`) && !config.has(`remote.${remote}.pushurl`)) return null;
  const urls = pushUrlsOf(config, remote);
  return urls.length === 1 ? urls[0] : null;
};

/** Where a remote name or URL pushes, comparable across names and spellings. */
const pushUrl = (config: GitConfig, remote: string, dir: string): string =>
  normalizedUrl(pushUrlsOf(config, remote).at(-1) ?? remote, dir);

/** The remote workit pushes to, from the same config `pushRemoteName` reads. */
const pushRemoteOf = (config: GitConfig, branch: string | null): string | null => {
  const remotes = new Set<string>();
  for (const key of config.keys()) {
    const name = /^remote\.(.+)\.url$/.exec(key)?.[1];
    if (name) remotes.add(name);
  }
  for (const candidate of [
    branch ? configValue(config, `branch.${branch}.pushremote`) : undefined,
    configValue(config, "remote.pushdefault"),
    branch ? configValue(config, `branch.${branch}.remote`) : undefined,
  ])
    if (candidate && candidate !== "." && remotes.has(candidate)) return candidate;
  if (remotes.has("origin")) return "origin";
  return remotes.size === 1 ? [...remotes][0] : null;
};

/**
 * A push names the remote workit itself pushes to: none (the default), its
 * name, or another name or URL that pushes to the same place (a second
 * remote, an insteadOf rewrite, the URL spelled out).
 */
const toPushRemote = (repo: Repo, remote: string | null, config: GitConfig): boolean => {
  // None, or one the shell computes (`"$(git remote get-url origin)"`): it may well be it.
  if (remote === null || /[$`]/.test(remote)) return true;
  // No known push remote: the named one may well be it.
  const pushRemote = pushRemoteOf(config, repo.branch);
  if (pushRemote === null || pushRemote === remote) return true;
  return pushUrl(config, remote, repo.dir) === pushUrl(config, pushRemote, repo.dir);
};

// ---------------------------------------------------------------------------
// pre-tool: refuse or nudge

const quote = (text: string) => `\`${text}\``;

/**
 * The repository's release tag prefix as `workit git push --release` reads
 * it (git/ops releaseLinesOf): the branch policy's `releaseTagPrefix`, else
 * the workspace's, else git-flow's versiontag, else the prefix its own tags
 * use, else `v`. An unreadable config falls through to git's view.
 */
const tagPrefixOf = (dir: string): string => {
  let configured: unknown;
  try {
    const policy = resolveRuntimeWorkspacePolicy(
      dir,
      "branch",
      process.env.WORKIT_PROFILE?.trim() || undefined,
    ).policy as Record<string, unknown> | undefined;
    configured = policy?.releaseTagPrefix;
    if (typeof configured !== "string") configured = workspaceReleaseTagPrefix(dir);
  } catch {
    configured = undefined;
  }
  return releaseTagPrefixOf(dir, configured);
};

const refusal = (action: RawAction, branch: string | null, dir?: string): string => {
  if (action.kind === "merge")
    return `workit: raw ${quote(action.via === "api" ? `${action.forge} api` : action.forge === "gh" ? "gh pr merge" : "glab mr merge")}${action.via === "api" ? " merge" : ""} bypasses the merge grant and the verdict gate. Run ${quote("workit pr merge")} instead (it checks both; ${quote("workit help pr")}).`;
  // Finishing a release (git-flow main/develop, the github-flow trunk, a
  // custom protected branch): the push has its own granted verb.
  const plainPush = action.kind === "push" && !action.blindForce && !action.deletes;
  if (dir && branch && plainPush && releaseBranch(dir, branch))
    return `workit: raw ${quote("git push")} onto ${branch}, a protected release branch, bypasses workit's protected-branch check. To finish a release or hotfix, push it with ${quote(`workit git push --release ${branch} [--release ${tagPrefixOf(dir)}<version>]`)}: it pushes ${branch} (fast-forward only) and the release tag, verifies the remote and records it, under the ${quote("release")} grant (if refused, ask the user to run ${quote("workit grant set <workspace> release=true")}). Feature work goes through ${quote("workit git push")} and ${quote("workit pr merge")}.`;
  return `workit: raw ${quote("git push")}${action.kind === "push" && action.blindForce ? " --force" : ""} onto ${branch}, a protected branch or the default target, bypasses workit's protected-branch check. Push your feature branch with ${quote("workit git push")} (${quote("workit git push --force-with-lease")} to rewrite it) and land it with ${quote("workit pr merge")}.`;
};

/** Text whose only expansions are `$NAME` and `${NAME}`: they run nothing. */
const PLAIN_EXPANSION = /^(?:[^$`]|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})*$/u;

/**
 * One word of a command line a hook prints: bare when plain, else
 * single-quoted, a literal. A word the shell expanded as written (`expands`)
 * whose only expansions are `$NAME`/`${NAME}` is double-quoted so it still
 * expands; any other (`$(…)`, a backtick, `${x:-…}`) prints literally, so a
 * retry never runs what the original did not.
 */
export const shellWord = (text: string, expands = false): string => {
  if (/^[\w@%+=:,./-]+$/u.test(text)) return text;
  if (expands && text.includes("$") && PLAIN_EXPANSION.test(text))
    return `"${text.replaceAll(/["\\]/gu, "\\$&")}"`;
  return `'${text.replaceAll("'", "'\\''")}'`;
};

/** The words `command` writes for the shell to expand, in nested scripts too (`bash -c '…'`). */
const expandingWords = (
  command: string,
  dialect: ShellDialect,
  found = new Set<string>(),
  depth = 0,
): Set<string> => {
  for (const segment of segmentsOf(command, dialect))
    segment.words.forEach((text, index) => {
      if (segment.expands?.includes(index)) found.add(text);
      else if (depth < MAX_DEPTH && /\s/u.test(text))
        expandingWords(text, "posix", found, depth + 1);
    });
  return found;
};

/**
 * shellWord for words taken from `command`: a word keeps a `$NAME` expandable
 * only when `command` wrote it so (unquoted or double-quoted), never when it
 * was single-quoted. Read lazily, once.
 */
export const wordsOf = (command: string, dialect: ShellDialect = "posix") => {
  const expands = expandsIn(command, dialect);
  return (text: string): string => shellWord(text, expands(text));
};

/** Whether `command` writes a word with this text for the shell to expand. Read lazily, once. */
export const expandsIn = (command: string, dialect: ShellDialect = "posix") => {
  let expanding: Set<string> | undefined;
  return (text: string): boolean => (expanding ??= expandingWords(command, dialect)).has(text);
};

/**
 * Whether `command` is one call to retry faithfully: a single command (past
 * wrappers), or one after `cd <dir> &&` steps the retry's `--cwd` carries.
 */
const oneCall = (command: string, dialect: ShellDialect): boolean => {
  const steps = /^(?:\s*cd\s+[^\s;&|<>()$`'"\\]+\s*&&)*([\s\S]*)$/u.exec(command);
  return !!steps && !!simpleCommand(steps[1], dialect);
};

/** A flag and its value as the workit CLI reads it: a value starting with `-` joins with `=`. */
const flagWord = (flag: string, value: string, asWritten: (text: string) => string): string[] =>
  value.startsWith("-") ? [`${flag}=${asWritten(value)}`] : [flag, asWritten(value)];

/**
 * How a raw PR/MR write's flags map onto the workit verb: a boolean flag to
 * its workit words, a value flag to its workit flag (`split`: a gh/glab
 * comma list, one workit flag per item). A flag missing here has no workit
 * equivalent, so the raw call has no faithful retry.
 */
type PrFlags = {
  verb: "ready" | "merge" | "edit";
  booleans: Record<string, string[]>;
  values: Record<string, { flag: string; split?: true }>;
};
const PR_FLAGS: Record<string, PrFlags> = {
  "gh ready": { verb: "ready", booleans: { "--undo": ["--undo"] }, values: {} },
  "gh merge": {
    verb: "merge",
    booleans: {
      "--squash": ["--squash"],
      "-s": ["--squash"],
      "--merge": ["--merge"],
      "-m": ["--merge"],
      "--rebase": ["--rebase"],
      "-r": ["--rebase"],
      "--delete-branch": ["--delete-branch"],
      "-d": ["--delete-branch"],
    },
    values: {
      "--subject": { flag: "--subject" },
      "-t": { flag: "--subject" },
      "--body": { flag: "--body" },
      "-b": { flag: "--body" },
      "--body-file": { flag: "--body-file" },
      "-F": { flag: "--body-file" },
    },
  },
  "gh edit": {
    verb: "edit",
    booleans: {},
    values: {
      "--title": { flag: "--title" },
      "-t": { flag: "--title" },
      "--body-file": { flag: "--body-file" },
      "-F": { flag: "--body-file" },
      "--add-label": { flag: "--add-label", split: true },
      "--remove-label": { flag: "--remove-label", split: true },
      "--add-reviewer": { flag: "--add-reviewer", split: true },
      "--base": { flag: "--base" },
      "-B": { flag: "--base" },
    },
  },
  "glab merge": {
    verb: "merge",
    booleans: {
      "--squash": ["--squash"],
      "-s": ["--squash"],
      "--rebase": ["--rebase"],
      "-r": ["--rebase"],
      "--remove-source-branch": ["--delete-branch"],
      "-d": ["--delete-branch"],
      "--yes": [],
      "-y": [],
    },
    values: {},
  },
  "glab update": {
    verb: "edit",
    booleans: { "--ready": [], "-r": [], "--draft": ["--undo"], "--yes": [], "-y": [] },
    values: {
      "--title": { flag: "--title" },
      "-t": { flag: "--title" },
      "--label": { flag: "--add-label", split: true },
      "-l": { flag: "--add-label", split: true },
      "--unlabel": { flag: "--remove-label", split: true },
      "-u": { flag: "--remove-label", split: true },
      "--target-branch": { flag: "--base" },
    },
  },
};

type PrWrite = { raw: string; call: string };

/**
 * The `workit pr ready|merge|edit` call that does what a raw `gh pr
 * ready|merge|edit` or `glab mr merge|update` does (#1014), or null when
 * none does it faithfully: a flag workit lacks, a PR named by another
 * branch, or another repository than the checkout's (`-R`, GH_REPO, a PR
 * URL), which `workit pr` cannot reach from here.
 */
const prRetry = (
  cwd: string,
  repo: Repo,
  invocation: RawInvocation,
  cache: ConfigCache,
  asWritten: (text: string) => string,
): PrWrite | null => {
  const forge = invocation.tool;
  if (forge === "git") return null;
  const values = VALUE_OPTIONS[forge];
  const args = invocation.args;
  let verb: string | undefined;
  let at = 1;
  // The verb stands after any options (`gh pr -R o/r ready 1`), as rawAction reads it.
  for (; at < args.length; at++) {
    if (!args[at].startsWith("-")) {
      verb = args[at];
      break;
    }
    if (values.has(args[at])) at++;
  }
  const table = PR_FLAGS[`${forge} ${verb}`];
  if (!table) return null;
  const words: string[] = [];
  const repos: string[] = [];
  let selector: string | undefined;
  let ready = false;
  const rest = [...args.slice(1, at), ...args.slice(at + 1)];
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const value = () => (eq > 0 ? arg.slice(eq + 1) : rest[++index]);
    if (name === "-R" || name === "--repo") {
      const named = value();
      if (named === undefined) return null;
      repos.push(named);
    } else if (/^-R./.test(arg)) repos.push(arg.slice(2).replace(/^=/, ""));
    else if (eq < 0 && Object.hasOwn(table.booleans, arg)) {
      if (forge === "glab" && (arg === "--ready" || arg === "-r" || arg === "--draft")) {
        // Both `--ready` and `--draft`: which wins is glab's call, not one workit call.
        if (ready && words.includes("--undo") !== (arg === "--draft")) return null;
        ready = true;
      }
      words.push(...table.booleans[arg]);
    } else if (Object.hasOwn(table.values, name)) {
      const given = value();
      if (given === undefined) return null;
      const { flag, split } = table.values[name];
      // A list the shell expands (`"$L"`) splits only after it runs.
      if (split && given.includes(",") && /[$`]/.test(given)) return null;
      for (const item of split ? given.split(",").filter(Boolean) : [given])
        words.push(...flagWord(flag, item, asWritten));
    } else if (arg.startsWith("-") || selector !== undefined) return null;
    else selector = arg;
  }
  // glab `mr update --ready|--draft` is `workit pr ready`, and only alone.
  const workitVerb = ready ? "ready" : table.verb;
  if (ready && words.some((word) => word !== "--undo")) return null;
  const pr: string[] = [];
  if (selector !== undefined) {
    const url =
      /^(https?:\/\/[^/]+\/.+?)\/(?:-\/)?(?:pull|merge_requests)\/(\d+)(?:[/?#].*)?$/.exec(
        selector,
      );
    const number = url?.[2] ?? /^[#!]?(\d+)$/.exec(selector)?.[1];
    if (url) repos.push(url[1]);
    if (number) pr.push("--pr", number);
    else if (/\$[A-Za-z_{]/.test(selector)) pr.push("--pr", asWritten(selector));
    else if (selector !== repo.branch) return null;
  }
  const env = invocation.env ?? {};
  if (forge === "gh" && (env.GH_REPO ?? process.env.GH_REPO))
    repos.push(env.GH_REPO ?? process.env.GH_REPO ?? "");
  if (repos.length) {
    const config = gitConfig(repo.dir, invocation, cache);
    const { GH_REPO: _named, ...own } = env;
    const key = (named: string, from: Record<string, string>) => {
      const found = forgeRepo(forge === "gh", named, from, config, repo.branch, repo.dir);
      return found instanceof Error ? null : (found.remotes[0]?.key.toLowerCase() ?? null);
    };
    const checkout = key("", own);
    if (!checkout || repos.some((named) => /[$`]/.test(named) || key(named, own) !== checkout))
      return null;
  }
  const dir = path.resolve(cwd, invocation.dir ?? ".");
  const call = [
    `workit pr ${workitVerb}`,
    ...(dir === path.resolve(cwd) ? [] : ["--cwd", shellWord(dir)]),
    ...pr,
    ...words,
  ].join(" ");
  return { raw: `${forge} ${forge === "gh" ? "pr" : "mr"} ${verb}`, call };
};

/**
 * Raw PR/MR writes with a faithful workit call: denied, each call named. A
 * command that is that one call (`retry`) gets it as `Retry as:`; a chain or
 * loop does more than the call, so it has none.
 */
const prWriteRefusal = (writes: PrWrite[], retry: boolean): string => {
  const raws = [...new Set(writes.map((write) => quote(write.raw)))].join(", ");
  const calls = writes.map((write) => quote(write.call)).join(", ");
  const why = `workit: raw ${raws} changes the PR past workit's checks (the pr grant, and that the PR is this session's own).`;
  if (retry && writes.length === 1)
    return `${why} Run ${calls} instead.\nRetry as: ${writes[0].call}`;
  return `${why} Run ${writes.length > 1 ? `each as its own call: ${calls}` : `${calls} as its own call`}, in place of the raw ${writes.length > 1 ? "ones" : "one"}; the rest of this command is yours to run apart.`;
};

/** A raw `gh api`/`glab api` ref write (#1027): denied like a raw push of that ref. */
const refWriteRefusal = (action: Extract<RawAction, { kind: "ref-write" }>): string => {
  if (action.unread)
    return `workit: raw ${quote(`${action.forge} api graphql`)} sends a document the hook cannot read (a file, stdin it does not see, or a shell expansion), so it may merge, write a ref or change branch protection past workit's checks. Write the document inline in single quotes, run the change through ${quote("workit git push")}, ${quote("workit release tag <tag>")} or ${quote("workit pr merge")}, or ask the user to run it.`;
  if (action.setting)
    return `workit: raw ${quote(`${action.forge} api`)} changes branch protection, a ruleset or the default branch on the forge directly: that guards what ${quote("workit git push")} and ${quote("workit pr merge")} may do, and no agent call changes it. Ask the user to change it in the forge's settings.`;
  const steers = [
    ...(action.branch
      ? [
          `push a branch with ${quote("workit git push")} (it refuses protected branches and verifies the remote tip)`,
        ]
      : []),
    ...(action.tag
      ? [
          `tag a release with ${quote("workit release tag <tag>")} or ${quote("workit git push --release <tag>")}, under the ${quote("release")} grant`,
        ]
      : []),
  ];
  return `workit: raw ${quote(`${action.forge} api`)} writes ${action.ref ?? (action.tag && !action.branch ? "a tag" : action.branch && !action.tag ? "a branch" : "a ref")} on the forge directly, past workit's protected-branch check${action.tag ? " and the release grant" : ""}. Instead, ${steers.join("; ")}.`;
};

type PushAction = Extract<RawAction, { kind: "push" }>;

/** The local branches and tags, and the remote's branches as last fetched: one git call. */
type RefFacts = {
  heads: Set<string>;
  tags: Set<string>;
  remoteHeads: Set<string>;
};

const refFacts = (repo: Repo, remote: string): RefFacts => {
  const facts: RefFacts = {
    heads: new Set(),
    tags: new Set(),
    remoteHeads: new Set(),
  };
  const listed = spawnSync(
    "git",
    ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags", `refs/remotes/${remote}`],
    { cwd: repo.dir, encoding: "utf8", timeout: 5_000 },
  );
  const remotePrefix = `refs/remotes/${remote}/`;
  for (const ref of (listed.stdout ?? "").split("\n")) {
    if (ref.startsWith("refs/heads/")) facts.heads.add(ref.slice(11));
    else if (ref.startsWith("refs/tags/")) facts.tags.add(ref.slice(10));
    else if (ref.startsWith(remotePrefix)) facts.remoteHeads.add(ref.slice(remotePrefix.length));
  }
  return facts;
};

/**
 * The branches a glob refspec writes (`refs/heads/*:refs/heads/*`): every
 * local ref its source matches, mapped onto its destination.
 */
const globBranches = (repo: Repo, glob: { source: string; destination: string }): string[] => {
  const source = glob.source.startsWith("refs/") ? glob.source : `refs/heads/${glob.source}`;
  const [sourcePrefix, sourceSuffix = ""] = source.split("*");
  const [destinationPrefix, destinationSuffix = ""] = glob.destination.split("*");
  const listed = spawnSync(
    "git",
    [
      "for-each-ref",
      "--format=%(refname)",
      sourcePrefix.slice(0, sourcePrefix.lastIndexOf("/") + 1),
    ],
    { cwd: repo.dir, encoding: "utf8", timeout: 5_000, windowsHide: true },
  );
  const names: string[] = [];
  for (const ref of (listed.stdout ?? "").split("\n")) {
    if (!ref.startsWith(sourcePrefix) || !ref.endsWith(sourceSuffix)) continue;
    const middle = ref.slice(sourcePrefix.length, ref.length - sourceSuffix.length);
    const { name } = pushDestination(destinationPrefix + middle + destinationSuffix);
    if (name) names.push(name);
  }
  return names;
};

/**
 * The branches a push writes on the remote: its named refspecs, a glob's
 * matches, and, with no refspec, what `remote.<name>.push` or push.default
 * picks (`upstream` pushes onto the upstream's name, `matching` onto every
 * branch both sides have, `nothing` onto none). `null` is the current branch.
 */
const pushedBranches = (
  action: PushAction,
  repo: Repo,
  config: GitConfig,
  facts: RefFacts,
  remote: string,
): Array<string | null> => {
  const targets = action.implicit ? [] : [...action.targets];
  const globs = [...(action.globs ?? [])];
  let matching = action.matching === true;
  const configured = action.implicit ? config.get(`remote.${remote}.push`) : undefined;
  if (configured?.length) {
    const parsed = pushRefspecs(configured);
    targets.push(...parsed.targets);
    globs.push(...parsed.globs);
    matching ||= parsed.matching;
  } else if (action.implicit) {
    const mode = (configValue(config, "push.default") ?? "simple").toLowerCase();
    const merge = repo.branch ? configValue(config, `branch.${repo.branch}.merge`) : undefined;
    if (mode === "matching") matching = true;
    else if ((mode === "upstream" || mode === "tracking") && merge?.startsWith("refs/heads/"))
      targets.push(merge.slice(11));
    else if (mode !== "nothing") targets.push(null);
  }
  if (action.allBranches) targets.push(...facts.heads);
  if (matching) for (const head of facts.heads) if (facts.remoteHeads.has(head)) targets.push(head);
  for (const glob of globs) targets.push(...globBranches(repo, glob));
  return targets;
};

/**
 * The literal names a computed one can stand for: `${X:-main}` is `main`
 * when X is unset, and `${X}main` is `main` when X is empty.
 */
const literalReadings = (name: string): string[] => {
  if (!/[$`]/.test(name)) return [name];
  const withDefaults = name
    .replace(/\$\{\w+:?[-=]([^}$`]*)\}/g, "$1")
    .replace(/\$\{\w+\}|\$\w+/g, "");
  return /[$`]/.test(withDefaults) || !withDefaults ? [] : [withDefaults];
};

/** A protected branch or the default target; `heads/<b>` reaches `refs/heads/<b>` on the remote. */
const guardedTarget = (dir: string, target: string): string | null => {
  for (const branch of literalReadings(target)) {
    if (guardedBranch(dir, branch)) return branch;
    const bare = branch.startsWith("heads/") ? branch.slice(6) : null;
    if (bare && guardedBranch(dir, bare)) return bare;
  }
  return null;
};

/** `<prefix>X.Y.Z[suffix]`: a release tag name of this repository, made or not. */
const isReleaseTagName = (name: string, prefix: string): boolean =>
  name.startsWith(prefix) &&
  /^\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z._+-]*)?$/u.test(name.slice(prefix.length));

/** A bare refspec naming a local tag and no local branch pushes the tag. */
const isTag = (facts: RefFacts, name: string): boolean =>
  facts.tags.has(name) && !facts.heads.has(name);

/** The push of one named tag, the way out of a push that sends them all. */
const oneTagPush = (dir: string): string =>
  `push the one tag you mean with ${quote(`workit git push --release ${tagPrefixOf(dir)}<version>`)}`;

/** What `--tags` and `--mirror` do beyond the refs they name (#1229). */
const EVERY_TAG = "It sends every local tag the remote lacks, a test or fixture tag included";

/** The sentence a refusal of a push that sends every tag ends with, whatever refused it. */
const everyTag = (action: PushAction, dir: string): string =>
  action.allTags || action.mirror ? ` ${EVERY_TAG}: ${oneTagPush(dir)}.` : "";

/** At most this many tags are named in a refusal. */
const MAX_NAMED_TAGS = 5;

/**
 * Why a raw `--follow-tags` push is refused, or null: annotated tags its refs
 * reach that the remote lacks would go along unnamed (#1229). The remote is
 * asked only when there is such a tag; unreadable, the push is not judged.
 */
const followTagsRefusal = (
  action: PushAction,
  repo: Repo,
  facts: RefFacts,
  remote: string,
): string | null => {
  if (!action.followTags || action.deletes) return null;
  const sources = [
    ...action.followTags,
    ...(action.allBranches || action.matching
      ? [...facts.heads].map((head) => `refs/heads/${head}`)
      : []),
    // A ref the shell computes is not judged; a glob names no single commit.
  ].filter((source) => !/[$`*]/.test(source));
  if (!sources.length) return null;
  const reached = spawnSync(
    "git",
    [
      "for-each-ref",
      "--format=%(objecttype) %(refname)",
      ...sources.map((source) => `--merged=${source}`),
      "refs/tags",
    ],
    { cwd: repo.dir, encoding: "utf8", timeout: 5_000, windowsHide: true },
  );
  const annotated = (reached.stdout ?? "")
    .split("\n")
    .filter((line) => line.startsWith("tag refs/tags/"))
    .map((line) => line.slice("tag refs/tags/".length));
  if (!annotated.length) return null;
  const listed = remoteRefs(repo, remote, "tags");
  const missing = listed ? annotated.filter((tag) => !listed.has(tag)) : [];
  if (!missing.length) return null;
  const more = missing.length - MAX_NAMED_TAGS;
  const named = `${missing.slice(0, MAX_NAMED_TAGS).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return `workit: raw ${quote("git push --follow-tags")} also sends ${missing.length > 1 ? "tags" : "tag"} ${named}, which ${remote} does not have. Push the branch with ${quote("workit git push")} (it sends no tag), and ${oneTagPush(repo.dir)}, under the ${quote("release")} grant.`;
};

/**
 * A raw tag push (`git push origin v1.0`, `refs/tags/v1.0`, `--tags`) skips
 * the release grant: denied with the workit command.
 */
const tagRefusal = (action: PushAction, facts: RefFacts, dir: string): string | null => {
  // A release tag or release package tag not made yet (`2.1.0` where the
  // tags are bare, `pkg-a@0.9.0`; no such ref here) is still a tag push,
  // never a new branch: the config is read only for a name with a digit that
  // is no local branch or tag.
  let packages: ReleasePackage[] | undefined;
  let prefix: string | undefined;
  const unmade = action.targets.filter(
    (name): name is string =>
      name !== null &&
      /\d/u.test(name) &&
      !facts.tags.has(name) &&
      !facts.heads.has(name) &&
      (isReleaseTagName(name, (prefix ??= tagPrefixOf(dir))) ||
        packageOfTag(name, (packages ??= workspaceReleasePackages(dir).packages)) !== null),
  );
  const tags = [
    ...(action.tags ?? []),
    ...action.targets.filter((name): name is string => name !== null && isTag(facts, name)),
    ...unmade,
  ];
  if (!tags.length && !action.allTags) return null;
  const tagPrefix = prefix ?? tagPrefixOf(dir);
  // A floating alias (v1, v1.4) moves only with release tag --float-major (#1015).
  const alias = tags
    .map((tag) => tag.replace(/^refs\/tags\//u, ""))
    .find((tag) => tag.startsWith(tagPrefix) && /^\d+(\.\d+)?$/u.test(tag.slice(tagPrefix.length)));
  if (alias)
    return `workit: raw ${quote("git push")} of alias tag ${alias} bypasses the release grant. Move it with ${quote(`workit release tag ${tagPrefix}${alias.slice(tagPrefix.length).split(".")[0]}.<minor>.<patch> --float-major`)} (no forge release).`;
  const shape = `${tagPrefix}<version>`;
  const shapes = [shape, ...packageTagShapes(packages ?? workspaceReleasePackages(dir).packages)];
  const named = tags.length ? tags.join(" --release ") : shape;
  const create = unmade.length
    ? ` ${unmade.join(", ")} is not a tag here yet: create it first with ${quote(`git tag -a ${unmade[0]} -m '<notes>' <release commit>`)}${unmade.every((name) => isReleaseTagName(name, tagPrefix)) ? "" : `, or let ${quote("workit release package <name> <version>")} tag, push and publish it`}.`
    : "";
  return `workit: raw ${quote(`git push${action.allTags ? " --tags" : ""}`)} of ${tags.length ? `tag ${tags.join(", ")}` : "tags"} bypasses the release grant. Push a release tag with ${quote(`workit git push --release ${named}`)} (${shapes.join(", ")} tags whose commit the production branch already has; a tag never moves), under the ${quote("release")} grant (if refused, ask the user to run ${quote("workit grant set <workspace> release=true")}).${create}${action.allTags ? ` ${EVERY_TAG}.` : ""}`;
};

/** The remote's branches or tags (`ls-remote`, bounded); null when it cannot be read. */
const remoteRefs = (repo: Repo, remote: string, kind: "heads" | "tags"): Set<string> | null => {
  const prefix = `refs/${kind}/`;
  const listed = spawnSync("git", ["ls-remote", `--${kind}`, remote], {
    cwd: repo.dir,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (listed.status !== 0) return null;
  return new Set(
    (listed.stdout ?? "")
      .split("\n")
      .map((line) => line.split("\t")[1] ?? "")
      .filter((ref) => ref.startsWith(prefix))
      .map((ref) => ref.slice(prefix.length)),
  );
};

/**
 * A branch name that would be new on the remote and that the workspace policy
 * does not allow, with the closest allowed name. An existing remote branch
 * (`dependabot/…`, a legacy name) is never judged: pushing it is not a new
 * name. `--all`/`--branches` expand to every local branch.
 */
const offPolicyPush = (action: PushAction, repo: Repo, facts: RefFacts, remote: string) => {
  const names = action.allBranches
    ? [...facts.heads]
    : action.targets.map((target) => target ?? repo.branch);
  // Asked only when a tracking ref is missing, and listed once per push.
  // Unreachable answers yes: fail open.
  let listed: Set<string> | null | undefined;
  const remoteHas = (branch: string) =>
    (listed === undefined ? (listed = remoteRefs(repo, remote, "heads")) : listed)?.has(branch) ??
    true;
  for (const branch of names) {
    // A name the shell computes is not judged (like `git switch -c $B`).
    if (!branch || /[$`]/.test(branch)) continue;
    if (action.deleted?.includes(branch) || isTag(facts, branch)) continue;
    if (facts.remoteHeads.has(branch)) continue;
    const check = validateBranchNameFor(repo.dir, branch);
    if (check.ok || check.rule !== "allowed_pattern" || remoteHas(branch)) continue;
    return `workit: raw ${quote("git push")} onto ${branch}: ${check.error}`;
  }
  return null;
};

const nudgeFor = (action: RawAction): string | null => {
  switch (action.kind) {
    case "commit": {
      return action.amend
        ? `workit: raw ${quote("git commit --amend")} is recorded for this session; for new commits prefer ${quote("workit git commit -m '<msg>'")} (adds the Workit-Session trailer and checks branch and commit policy).`
        : `workit: prefer ${quote("workit git commit -m '<msg>' [--all | -- <paths>]")}: it adds the Workit-Session trailer and checks branch and commit policy.`;
    }
    case "push":
      return action.blindForce
        ? `workit: ${quote("git push --force")} overwrites without a lease; use ${quote("workit git push --force-with-lease")}.`
        : `workit: prefer ${quote("workit git push")}: it refuses protected branches and verifies the remote tip.`;
    case "pr-create":
      return `workit: prefer ${quote("workit pr create --fill")} (or --title/--body): it records the PR the merge gate checks.`;
    // Read-only: raw is fine (the contract says so once).
    case "pr-read":
    case "forge":
    case "merge":
    case "ref-write":
      return null;
  }
};

/**
 * Why a raw push to workit's push remote is refused, or null: `--mirror`,
 * a protected branch or the default target, a tag (`--follow-tags` ones
 * included), or a new off-policy name.
 */
const pushRefusal = (action: PushAction, repo: Repo, config: GitConfig): string | null => {
  if (!toPushRemote(repo, action.remote, config)) return null;
  if (action.mirror)
    return `workit: raw ${quote("git push --mirror")} rewrites and deletes every remote ref, protected branches and tags included. Push one branch with ${quote("workit git push")}.${everyTag(action, repo.dir)}`;
  const remote = action.remote ?? pushRemoteOf(config, repo.branch) ?? "origin";
  const facts = refFacts(repo, remote);
  const targets = pushedBranches(action, repo, config, facts, remote);
  const pushed = { ...action, targets };
  // `--all` names the new off-policy branch before the protected one it also pushes.
  const offPolicy = action.allBranches ? offPolicyPush(pushed, repo, facts, remote) : null;
  if (offPolicy) return offPolicy;
  for (const target of targets) {
    const guarded = guardedTarget(repo.dir, target ?? repo.branch ?? "");
    if (!guarded) continue;
    // No tracking ref: the remote may be new and empty, where `workit git push` makes the first push.
    const first =
      !action.blindForce && !action.deletes && !facts.remoteHeads.has(guarded)
        ? ` ${remote} has no ${guarded} as last fetched: if it is a new, empty remote, ${quote("workit git push")} from ${guarded} makes that first push (it checks the remote first).`
        : "";
    return refusal(action, guarded, repo.dir) + first + everyTag(action, repo.dir);
  }
  return (
    tagRefusal(pushed, facts, repo.dir) ??
    (action.deletes ? null : offPolicyPush(pushed, repo, facts, remote)) ??
    followTagsRefusal(action, repo, facts, remote)
  );
};

type Located = {
  action: RawAction;
  repo: Repo;
  invocation: RawInvocation;
  workit: boolean;
};

/**
 * Raw invocations with a meaning, each with its Workit repository. A git
 * subcommand that is not one of git's own is resolved as an alias first
 * (inside a Workit workspace only: that costs one config read). `all` keeps
 * those in any repository too (`workit: false`): grants govern them.
 */
const actionsIn = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
  cache: ConfigCache = new Map(),
  all = false,
): Located[] => {
  const out: Located[] = [];
  const repos = new Map<string, { repo: Repo; workit: boolean } | null>();
  const repoFor = (relative: string | null) => {
    const dir = path.resolve(cwd, relative ?? ".");
    if (!repos.has(dir)) {
      const repo = repoAt(dir);
      const workit = repo !== null && isWorkitWorkspace(repo);
      repos.set(dir, repo && (workit || all) ? { repo, workit } : null);
    }
    return repos.get(dir) ?? null;
  };
  for (const raw of rawInvocations(command, dialect)) {
    if (raw.dir === undefined) continue;
    const known = raw.tool !== "git" || GIT_COMMANDS.has(raw.args[0] ?? "");
    // An alias outside a Workit workspace is read only when a grant could stop a push.
    const found = known ? null : repoFor(raw.dir);
    if (!known && !(found?.workit || (found && grantsMatter("push")))) continue;
    for (const invocation of known ? [raw] : expandGitAliases(cwd, raw, cache)) {
      if (invocation.dir === undefined) continue;
      const action = rawAction(invocation);
      // A forge call that names its repository is judged even outside a checkout.
      const at = !action
        ? null
        : (repoFor(invocation.dir) ??
          (all &&
          invocation.tool !== "git" &&
          explicitRepo(
            invocation.tool === "gh",
            ("repo" in action && action.repo) || "",
            invocation.env ?? {},
          )
            ? {
                repo: {
                  dir: path.resolve(cwd, invocation.dir ?? "."),
                  branch: null,
                } as Repo,
                workit: false,
              }
            : null));
      if (action && at) out.push({ action, invocation, ...at });
    }
  }
  return out;
};

/** Is `dir` in a repository Workit manages? */
export const inWorkitWorkspace = (dir: string): boolean => {
  const repo = repoAt(dir);
  return repo !== null && isWorkitWorkspace(repo);
};

/** A raw push, PR/MR create or merge in a Workit workspace (help and dry runs excluded). */
export const rawDelivery = (cwd: string, command: string, dialect: ShellDialect): boolean =>
  mentionsRawTool(command) &&
  actionsIn(cwd, command, dialect).some(
    ({ action }) => action.kind !== "commit" && action.kind !== "pr-read",
  );

/** Cheap pre-filter: no git/gh/glab word, nothing to do. */
const mentionsRawTool = (command: string) => /\b(?:git|gh|glab)\b/i.test(command);

const dialectOf = (input: HookInput): ShellDialect =>
  (input.event.kind === "shell.pre" || input.event.kind === "shell.post"
    ? input.event.dialect
    : undefined) ?? "posix";

/** The nudge kind an action shows: each is shown once per session (agent). */
const nudgeKind = (action: RawAction): string =>
  action.kind === "commit" && action.amend
    ? "commit-amend"
    : action.kind === "push" && action.blindForce
      ? "push-force"
      : action.kind;

/**
 * The nudges a session (or one of its subagents) has not been shown yet,
 * recorded as shown in the per-session marker. Without a session or a
 * marker, every nudge shows: the throttle fails open to repeating.
 */
const unseenNudges = (input: HookInput, nudges: Map<string, string>, store: string): string[] => {
  const session = input.session.id;
  const file = session ? sessionMarkerFile(input, session, store) : null;
  if (!file) return [...nudges.values()];
  const marker = readSessionMarker(file);
  const agent = input.session.agentId ? `${input.session.agentId}:` : "";
  const fresh = [...nudges.keys()].filter((kind) => !marker.raw.includes(agent + kind));
  if (fresh.length)
    writeSessionMarker(file, {
      ...marker,
      raw: [...marker.raw, ...fresh.map((kind) => agent + kind)],
    });
  return fresh.map((kind) => nudges.get(kind) as string);
};

/** pgrep/pkill short options that take a value: the rest of their cluster, else the next word. */
const PGREP_SHORT_VALUES = "dgGPstuUFOrq";
/** pgrep/pkill long options that take a value (`--euid root` or `--euid=root`). */
const PGREP_LONG_VALUES =
  /^--(?:delimiter|pgroup|group|parent|session|signal|terminal|euid|uid|pidfile|older|runstates|cgroup|ns|nslist|queue)$/;
/** pkill's signal option: `-9`, `-KILL`, `-SIGTERM`. */
const PKILL_SIGNAL = /^-(?:\d+|(?:SIG)?[A-Z]{2,}\d*)$/;

/** How a pgrep/pkill call matches: `-f`, `-x`/`--exact`, `-A`/`--ignore-ancestors`, and its pattern. */
const pgrepOptions = (tool: string, words: readonly string[]) => {
  const found = {
    full: false,
    exact: false,
    ancestors: true,
    pattern: undefined as string | undefined,
  };
  const flag = (char: string) => {
    if (char === "f") found.full = true;
    if (char === "x") found.exact = true;
    if (char === "A") found.ancestors = false;
  };
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (word === "--") {
      found.pattern ??= words[index + 1];
      break;
    }
    if (word.startsWith("--")) {
      const name = word.split("=")[0];
      if (name === "--full") flag("f");
      else if (name === "--exact") flag("x");
      else if (name === "--ignore-ancestors") flag("A");
      else if (PGREP_LONG_VALUES.test(name) && !word.includes("=")) index++;
    } else if (word.startsWith("-") && word.length > 1) {
      if (tool === "pkill" && PKILL_SIGNAL.test(word)) continue;
      for (let at = 1; at < word.length; at++) {
        const char = word[at];
        if (!PGREP_SHORT_VALUES.includes(char)) {
          flag(char);
          continue;
        }
        if (at === word.length - 1) index++;
        break;
      }
    } else found.pattern ??= word;
  }
  return found;
};

/**
 * `pattern` with its first literal letter or digit bracketed (`[p]laywright`),
 * never one inside a class, after an escape or in a `{n,m}` quantifier;
 * null when it has none.
 */
const bracketFirstLiteral = (pattern: string): string | null => {
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "\\") index++;
    else if (char === "[") {
      const close = pattern.indexOf("]", index + 2);
      if (close < 0) return null;
      index = close;
    } else if (char === "{") {
      const close = pattern.indexOf("}", index);
      if (close < 0) return null;
      index = close;
    } else if (char === "(" && pattern[index + 1] === "?") return null;
    else if (/[A-Za-z0-9]/.test(char))
      return `${pattern.slice(0, index)}[${char}]${pattern.slice(index + 1)}`;
  }
  return null;
};

/** Does `pattern`, as pgrep reads it (an extended regex), match `text`? */
const regexMatches = (pattern: string, text: string): boolean => {
  try {
    return new RegExp(pattern).test(text);
  } catch {
    return text.includes(pattern);
  }
};

/**
 * `pgrep -f`/`pkill -f` whose pattern matches the command line of the shell
 * running it (#1182): pkill kills that shell (exit 144), a `while pgrep -f`
 * wait never ends. The deny names the same command with the pattern's first
 * literal character bracketed, which matches the same processes but not
 * itself. A pattern with no safe letter to bracket, or whose retry would
 * still match itself, is left alone: the hook steers, it does not fence.
 */
const selfMatchDenial = (command: string, dialect: ShellDialect): HookDecision | null => {
  for (const words of commandLines(command, dialect)) {
    const tool = commandName(words[0]);
    if (tool !== "pkill" && tool !== "pgrep") continue;
    const { full, exact, ancestors, pattern } = pgrepOptions(tool, words);
    // `-x` matches a whole command line exactly; `-A` leaves out pgrep's own ancestors.
    if (!full || exact || !ancestors || !pattern || !regexMatches(pattern, command)) continue;
    const bracketed = bracketFirstLiteral(pattern);
    if (!bracketed) continue;
    const retry = bracketedRetry(command, dialect, pattern, bracketed);
    if (retry === command || regexMatches(bracketed, retry)) continue;
    return {
      kind: "deny",
      reason: `workit: ${quote(`${tool} -f ${pattern}`)} matches the command line of the shell running it too, so ${tool === "pkill" ? "it kills that shell (exit 144)" : "it always finds one more process, and a wait on it never ends"}.\nRetry as: ${retry}\nWhy: pgrep/pkill -f with a bracketed first character (${quote(bracketed)}) matches the same processes but never its own command line.`,
      unblock: retry,
    };
  }
  return null;
};

/** `command` with `pattern`'s word written as `bracketed`, quoted (unquoted, `[` is a glob). */
const bracketedRetry = (
  command: string,
  dialect: ShellDialect,
  pattern: string,
  bracketed: string,
): string => {
  for (const segment of segmentsOf(command, dialect, { spans: true })) {
    const at = segment.words.findIndex(
      (word, index) =>
        word === pattern &&
        segment.words.slice(0, index).some((name) => /^p(?:kill|grep)$/.test(commandName(name))),
    );
    const span = segment.spans?.[at];
    if (at >= 0 && span)
      return `${command.slice(0, span[0])}${shellWord(bracketed)}${command.slice(span[1])}`;
  }
  return command.replace(pattern, bracketed);
};

/** The user's config.json names protected branches: they hold in every repository (#792). */
const policyDeclared = (): boolean => {
  try {
    return !!readConfigTyped().config?.branchPolicy?.protected?.length;
  } catch {
    return false;
  }
};

const word = (text: string) => (/^[\w./@%+:,=-]+$/u.test(text) ? text : shellQuote(text));

/** `cat <<'EOF' … EOF` (quoted delimiter: no expansion), the usual commit message body. */
const HEREDOC = /^cat <<(['"])(\w+)\1\n([\s\S]*)\n\2\n?$/u;

/** One commit message word as git receives it, or null when the shell would change it. */
const messageOf = (segment: Segment, index: number): string | null => {
  const text = segment.words[index];
  if (text === undefined) return null;
  if (!segment.expands?.includes(index)) return text;
  const sub = segment.subs?.find((each) => text === `$(${each})`);
  const match = sub === undefined ? null : HEREDOC.exec(sub);
  if (!match || match[3].split("\n").includes(match[2])) return null;
  // Command substitution drops the trailing newlines.
  return match[3].replace(/\n+$/u, "");
};

/** Do two git dirs name one directory? win32 folds separators and drive-letter case. */
export const sameGitDir = (
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean => {
  if (platform !== "win32") return path.posix.resolve(a) === path.posix.resolve(b);
  const fold = (value: string) => path.win32.resolve(value).toLowerCase();
  return fold(a) === fold(b);
};

/**
 * `cd <worktree> && git add … && git commit -m …` from outside that linked
 * worktree: the `workit git --cwd <worktree> commit` call that makes the same
 * commit, or null. No host allow rule matches the compound, so it meets a
 * generic host denial otherwise (#792). Only a shape the call provably
 * reproduces is named: `&&` alone, `git add` with literal paths, `.`, `-A` or
 * `--all`, `git commit` with literal or quoted-heredoc `-m` values and
 * `--allow-empty`, and with paths nothing else already staged. Anything else
 * keeps the host's own decision.
 */
const cdCommitCall = (input: HookInput, command: string, target: string, repo: Repo) => {
  const { top, git, dir: store } = repo.location;
  if (
    !top ||
    !git ||
    sameGitDir(git.gitDir, path.dirname(store)) ||
    repoAt(input.cwd)?.location.top === top
  )
    return null;
  // Quoted text aside, the only operator is `&&`: no `;`, `||`, pipe, redirect or substitution.
  const bare = command.replaceAll(/'[^']*'|"(?:[^"\\]|\\.)*"/gu, "").replaceAll("&&", "");
  if (/[;|&<>`$()\n\\]/u.test(bare)) return null;
  const [cd, ...rest] = segmentsOf(command);
  const commit = rest.at(-1);
  if (cd?.words[0] !== "cd" || cd.words.length !== 2 || cd.expands?.length || !commit) return null;
  if (path.resolve(input.cwd, cd.words[1]) !== target) return null;
  if (rest.some((each) => each.redirects.length || each.stdin?.length || each.group)) return null;
  const adds = rest.slice(0, -1);
  if (!adds.length || commit.words[0] !== "git" || commit.words[1] !== "commit") return null;
  const paths: string[] = [];
  let all = false;
  for (const add of adds) {
    const [tool, verb, ...args] = add.words;
    if (tool !== "git" || verb !== "add" || add.expands?.length || add.subs?.length) return null;
    const named = args.filter((arg) => !["-A", "--all", "--"].includes(arg));
    if (named.some((arg) => arg.startsWith("-") || /[*?[\]]/u.test(arg))) return null;
    if (!named.length && !args.some((arg) => arg === "-A" || arg === "--all")) return null;
    if (named.length) paths.push(...named);
    else all = true;
  }
  const messages: string[] = [];
  let allowEmpty = false;
  for (let index = 2; index < commit.words.length; index++) {
    const arg = commit.words[index];
    let message: string | null = null;
    if (arg === "--allow-empty") {
      allowEmpty = true;
      continue;
    }
    if (arg === "-m" || arg === "--message") message = messageOf(commit, ++index);
    else if (!commit.expands?.includes(index) && /^(?:-m|--message=)./u.test(arg))
      message = arg.replace(/^(?:-m|--message=)/u, "");
    if (!message || message.startsWith("-")) return null;
    messages.push(message);
  }
  if (!messages.length) return null;
  // `-- <paths>` commits those paths only: the raw commit takes the whole index.
  if (!all) {
    const staged = spawnSync("git", ["diff", "--cached", "--quiet"], {
      cwd: target,
      timeout: 5_000,
    });
    if (staged.status !== 0) return null;
  }
  return [
    `workit git --cwd ${word(target)} commit`,
    ...messages.map((message) => `-m ${shellQuote(message)}`),
    ...(allowEmpty ? ["--allow-empty"] : []),
    all ? "--all" : `-- ${[...new Set(paths)].map(word).join(" ")}`,
  ].join(" ");
};

/**
 * Why a raw commit is refused, or null: onto a protected branch (workit
 * never commits there, as `workit git commit` reads it), or a `cd <worktree>
 * && … git commit` chain. Judged in a Workit workspace, and wherever the
 * user's config names protected branches. A command that switches branch or
 * runs workit first commits elsewhere: its branch is not judged.
 */
const commitRefusal = (
  input: HookInput,
  command: string,
  dialect: ShellDialect,
  { action, repo, invocation, workit }: Located,
): string | null => {
  if (action.kind !== "commit" || !(workit || policyDeclared())) return null;
  const switches =
    workitInvocations(command, dialect).length > 0 ||
    rawInvocations(command, dialect).some((raw) =>
      ["switch", "checkout", "worktree"].includes(raw.args[0] ?? ""),
    );
  let guarded = false;
  try {
    guarded =
      !!repo.branch && resolveBranchPolicyFor(repo.dir).protected.has(repo.branch.toLowerCase());
  } catch {}
  if (guarded && !switches && noRefs(repo))
    return `workit: raw ${quote("git commit")} on ${repo.branch}, a protected branch. This repository has no commit yet, so its root commit may go there: run ${quote("workit git commit -m '<msg>' [--all | -- <paths>]")} (it adds the Workit-Session trailer; later work goes on a branch).`;
  if (guarded && !switches)
    return `workit: raw ${quote("git commit")} on ${repo.branch}, a protected branch. Branch first: ${quote("workit git branch --kind feature --slug <slug>")} (uncommitted changes come along), then ${quote("workit git commit -m '<msg>' -- <paths>")}.`;
  const call =
    action.amend || dialect !== "posix" || typeof invocation.dir !== "string"
      ? null
      : cdCommitCall(input, command, path.resolve(input.cwd, invocation.dir), repo);
  return call && `workit: no ${quote("cd … &&")} chain; run ${quote(call)}.`;
};

// ---------------------------------------------------------------------------
// skipping the repository's git hooks (#1200)

/** git subcommands that run the repository's commit, merge, push or rebase hooks. */
export const HOOKED = new Set([
  "commit",
  "merge",
  "push",
  "cherry-pick",
  "revert",
  "am",
  "pull",
  "rebase",
]);
/** `--no-verify` skips a hook on these (`pull` hands it to its merge, `rebase` to pre-rebase). */
const VERIFY_SKIPPERS = new Set(["commit", "push", "merge", "am", "pull", "rebase"]);
/** `git config` options and verbs that read or remove: they never set `core.hooksPath`. */
const CONFIG_KEEPS =
  /^(?:--get\S*|-l|--list|--unset\S*|--remove-section|--rename-section|-e|--edit|--show-\S+|--name-only|get|list|edit|unset|remove-section|rename-section)$/;
const CONFIG_VALUES = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment"]);

/** The `core.hooksPath` a `git config` invocation sets (any scope), as written, or null. */
const hooksPathWrite = (args: readonly string[]): string | null => {
  if (args.some((arg) => CONFIG_KEEPS.test(arg))) return null;
  const positionals: string[] = [];
  for (let index = 1; index < args.length; index++) {
    if (CONFIG_VALUES.has(args[index])) index++;
    else if (!args[index].startsWith("-")) positionals.push(args[index]);
  }
  const [key, value] = positionals[0] === "set" ? positionals.slice(1) : positionals;
  return key !== undefined && value !== undefined && HOOKS_PATH.test(key) ? key : null;
};
/** `core.hooksPath` (git keys are case-insensitive) as `-c`/`--config-env` spell it. */
const HOOKS_PATH = /^core\.hookspath(?:=|$)/i;
/** `--no-verify` and the abbreviations git accepts for it (`--no-ver` is ambiguous with `--no-verbose`). */
const NO_VERIFY = /^--no-veri(?:fy?)?$/;
const VERIFY = /^--veri(?:fy?)?$/;
/** `git commit` short options whose value follows in the same cluster or the next word. */
const COMMIT_SHORT_VALUES = "mFcCtuS";

/** The `-c core.hooksPath=…` spelling an invocation runs under, or null. */
const hooksPathSetting = (invocation: RawInvocation): string | null => {
  const config = invocation.config ?? [];
  for (let index = 0; index < config.length; index++) {
    const item = config[index];
    const next = config[index + 1] ?? "";
    if ((item === "-c" || item === "--config-env") && HOOKS_PATH.test(next))
      return `${item} ${next}`;
    if (item.startsWith("--config-env=") && HOOKS_PATH.test(item.slice("--config-env=".length)))
      return item;
  }
  const env = invocation.env ?? {};
  for (const [name, value] of Object.entries(env))
    if (/^GIT_CONFIG_KEY_\d+$/.test(name) && /^core\.hookspath$/i.test(value.trim()))
      return `${name}=${value}`;
  if (/core\.hookspath/i.test(env.GIT_CONFIG_PARAMETERS ?? "")) return "GIT_CONFIG_PARAMETERS";
  return null;
};

/** `--no-verify` (or `-n` on commit and am) left in force by the last of it and `--verify`. */
const skipsVerify = (args: readonly string[]): string | null => {
  const sub = args[0];
  let found: string | null = null;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (NO_VERIFY.test(arg)) found = arg;
    else if (VERIFY.test(arg)) found = null;
    else if (VALUE_OPTIONS.git.has(arg)) index++;
    else if (sub === "am" && arg === "-n") found = arg;
    else if (sub === "commit" && /^-[a-zA-Z]+$/.test(arg)) {
      // A short cluster (`-qn`) up to the first option that takes a value (`-nm msg`).
      for (const char of arg.slice(1)) {
        if (char === "n") found = arg;
        if (COMMIT_SHORT_VALUES.includes(char)) {
          if (arg.endsWith(char)) index++;
          break;
        }
      }
    }
  }
  return found;
};

/** The workit verb that does what a hook-skipping git subcommand does, through the hooks. */
const hookedRoute = (sub: string): string =>
  sub === "push"
    ? `push with ${quote("workit git push")}`
    : sub === "merge"
      ? `bring the base in with ${quote("workit git merge [<base>]")} (a conflict stops for you to resolve, then ${quote("workit git merge --continue")})`
      : sub === "commit"
        ? `commit with ${quote("workit git commit -m '<msg>' -- <paths>")}; to conclude a merge, ${quote("workit git merge --continue")} (or start it with ${quote("workit git merge [<base>]")})`
        : `run ${quote(`git ${sub}`)} without it, or bring the base in with ${quote("workit git merge [<base>]")} and commit with ${quote("workit git commit -m '<msg>' -- <paths>")}`;

/** Why one git invocation skips the repository's hooks, or null. */
const hooksBypass = (invocation: RawInvocation): string | null => {
  const sub = invocation.args[0] ?? "";
  if (invocation.tool !== "git" || asksHelp(invocation)) return null;
  const written = sub === "config" ? hooksPathWrite(invocation.args) : null;
  if (written)
    return `workit: ${quote(`git config ${written}`)} points git at other hooks, so every later commit, merge or push skips the repository's git hooks; it does not run. Leave ${quote("core.hooksPath")} as the repository set it (${quote("git config --unset core.hooksPath")} restores the default). A hook that refuses is a finding to fix (its output names the rule), not one to skip.`;
  if (!HOOKED.has(sub)) return null;
  const how =
    hooksPathSetting(invocation) ??
    (VERIFY_SKIPPERS.has(sub) ? skipsVerify(invocation.args) : null);
  if (!how) return null;
  return `workit: ${quote(`git ${sub}`)} with ${quote(how)} skips the repository's git hooks, so it does not run. Drop it and ${hookedRoute(sub)}. A hook that refuses is a finding to fix (its output names the rule), not one to skip.`;
};

/**
 * The first git commit, merge, push, cherry-pick, revert, am, pull or rebase
 * in a Workit workspace that skips the repository's hooks (`-c
 * core.hooksPath=…` however spelled, `--no-verify`), or `git config` that
 * sets `core.hooksPath`, resolving aliases there; null otherwise. A cheap
 * refusal of a mistake, not a lock: git can always be reached another way.
 */
const hooksBypassIn = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
  cache: ConfigCache,
): string | null => {
  const workspace = new Map<string, boolean>();
  const inWorkspace = (dir: string) => {
    if (!workspace.has(dir)) workspace.set(dir, inWorkitWorkspace(dir));
    return workspace.get(dir) as boolean;
  };
  for (const raw of rawInvocations(command, dialect)) {
    if (raw.tool !== "git" || raw.dir === undefined) continue;
    const known = GIT_COMMANDS.has(raw.args[0] ?? "");
    const found = known ? hooksBypass(raw) : null;
    if (known && !found) continue;
    if (!inWorkspace(path.resolve(cwd, raw.dir ?? "."))) continue;
    if (found) return found;
    for (const invocation of expandGitAliases(cwd, raw, cache)) {
      const refused = invocation.dir === undefined ? null : hooksBypass(invocation);
      if (refused) return refused;
    }
  }
  return null;
};

/**
 * The pre-tool decision for a shell command: deny a gate bypass inside a
 * Workit workspace, else a nudge (as context) for routine raw delivery
 * commands, else nothing. Each nudge kind is shown once per session, and a
 * command that runs a workit verb itself gets none (denies still apply).
 * `nudge: false` asks for the deny alone and spends no nudge. Never throws.
 */
export function rawGitPre(
  input: HookInput,
  command: string,
  options: { nudge?: boolean } = {},
): HookDecision {
  try {
    // No textual pre-filter: quoting, escapes and encoded scripts hide the
    // tool's name from one (`g''it`, `pwsh -EncodedCommand`).
    const dialect = dialectOf(input);
    const nudges = new Map<string, string>();
    const prWrites: PrWrite[] = [];
    const asWritten = wordsOf(command, dialect);
    let store: string | null = null;
    const cache: ConfigCache = new Map();
    // A push git's environment sends to a repository the hook cannot read (#545).
    const blind = rawInvocations(command, dialect).find(
      (raw) => raw.redirect && rawAction(raw)?.kind === "push",
    );
    if (blind?.redirect) return deny(blindRedirect(blind.redirect));
    const skipped = hooksBypassIn(input.cwd, command, dialect, cache);
    if (skipped) return deny(skipped);
    const located = actionsIn(input.cwd, command, dialect, cache, true);
    // Grants first (#589): a resolved "not granted" denies; only a crash fails open.
    for (const { action, repo, invocation } of located) {
      const refused = grantRefusal(action, repo, invocation, cache);
      if (refused) return deny(refused);
    }
    for (const found of located) {
      const refused = commitRefusal(input, command, dialect, found);
      if (refused) return deny(refused);
    }
    for (const { action, repo, invocation, workit } of located) {
      if (!workit) continue;
      store ??= repo.location.dir;
      if (action.kind === "merge") {
        const retry = prRetry(input.cwd, repo, invocation, cache, asWritten);
        const named = !retry
          ? ""
          : oneCall(command, dialect)
            ? `\nRetry as: ${retry.call}`
            : ` Run ${quote(retry.call)} as its own call, in place of the raw one; the rest of this command is yours to run apart.`;
        return deny(`${refusal(action, null)}${named}`);
      }
      if (action.kind === "ref-write") return deny(refWriteRefusal(action));
      if (action.kind === "forge" && action.grant === "pr") {
        const retry = prRetry(input.cwd, repo, invocation, cache, asWritten);
        if (retry) prWrites.push(retry);
      }
      if (action.kind === "push") {
        const refused = pushRefusal(action, repo, gitConfig(repo.dir, invocation, cache));
        if (refused) return deny(refused);
      }
      const nudge = nudgeFor(action);
      if (nudge && !nudges.has(nudgeKind(action))) nudges.set(nudgeKind(action), nudge);
    }
    if (prWrites.length) return deny(prWriteRefusal(prWrites, oneCall(command, dialect)));
    const selfMatch = selfMatchDenial(command, dialect);
    if (selfMatch) return selfMatch;
    if (options.nudge === false || !store || nudges.size === 0) return NONE;
    if (workitInvocations(command, dialect).length > 0) return NONE;
    const shown = unseenNudges(input, nudges, store);
    return shown.length ? { kind: "context", text: shown.join("\n") } : NONE;
  } catch (error) {
    return error instanceof ShellAnalysisError ? analysisDenial(error) : NONE;
  }
}

/**
 * The forge repository a gh/glab call acts on: `-R` (gh `[HOST/]OWNER/REPO`
 * or GH_REPO; glab a URL only), else the cwd's as gh resolves it: the
 * `gh repo set-default` remote (`gh-resolved`), else upstream, else origin.
 */
const forgeRepo = (
  gh: boolean,
  named: string,
  env: Record<string, string>,
  config: GitConfig,
  branch: string | null,
  dir: string,
) => {
  const repo = explicitRepo(gh, named, env);
  const host = (
    gh
      ? (env.GH_HOST ?? process.env.GH_HOST ?? "github.com")
      : (env.GITLAB_HOST ??
        env.GL_HOST ??
        process.env.GITLAB_HOST ??
        process.env.GL_HOST ??
        "gitlab.com")
  ).replace(/^\w+:\/\/|\/+$/g, "");
  const parts = repo.split("/");
  // gh `[HOST/]OWNER/REPO`; glab `[HOST/]GROUP/…/REPO`, a host having a dot.
  const hosted = gh ? parts.length > 2 : parts.length > 2 && parts[0].includes(".");
  let url = /:\/\/|@/.test(repo)
    ? repo
    : parts.length > 1
      ? `https://${hosted ? "" : `${host}/`}${repo}`
      : "";
  if (!repo) {
    // An upstream off the push remote's host is skipped, as the verbs skip it (they take
    // the fork parent there, which needs the forge API): origin is the closest safe answer.
    const pushHost = pushHostOf(config, pushRemoteOf(config, branch) ?? "origin");
    const remote =
      (gh ? ghDefaultOf(config, pushHost, dir, env) : null) ??
      ["upstream", "origin"].find(
        (name) =>
          config.has(`remote.${name}.url`) &&
          (name === "origin" || pushHost === null || pushHostOf(config, name) === pushHost),
      );
    // Judged by its push URL, as the forge verbs judge a base remote.
    url = remote ? (pushUrlsOf(config, remote).at(-1) ?? "") : "";
  }
  const key = remoteKey(url);
  return key ? { remotes: [{ name: "forge", url, key }] } : Error("its repository is unknown");
};

/** The host a remote pushes to through its single push URL, or null (no URL, or several). */
const pushHostOf = (config: GitConfig, remote: string): string | null => {
  const url = singlePushUrl(config, remote);
  return url === null ? null : (remoteKey(url)?.split("/")[0] ?? null);
};

/**
 * The `gh repo set-default` remote the forge verbs honour (core resolveForge), or null:
 * the first `remote.<name>.gh-resolved` = `base` (the only value current gh writes) whose
 * remote has a single push URL on the push remote's host. Anything else falls back.
 */
const ghDefaultOf = (
  config: GitConfig,
  pushHost: string | null,
  dir: string,
  env: Record<string, string>,
): string | null => {
  for (const [key, value] of localGhResolved(dir, env)) {
    const name = key.slice(7, -12);
    if (!name || value !== "base") continue;
    const host = pushHostOf(config, name);
    return host !== null && host === pushHost ? name : null;
  }
  return null;
};

/**
 * Each `remote.<name>.gh-resolved` key in the repository-local config (where gh writes it;
 * a global or included key is never read), its last value. Empty on any failure.
 */
const localGhResolved = (dir: string, env: Record<string, string>): Map<string, string> => {
  const values = new Map<string, string>();
  const listed = spawnSync(
    "git",
    ["config", "--local", "-z", "--get-regexp", "^remote\\..+\\.gh-resolved$"],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
      env: { ...process.env, ...env },
    },
  );
  for (const entry of (listed.stdout ?? "").split("\0")) {
    const split = entry.indexOf("\n");
    if (split > 0) values.set(entry.slice(0, split), entry.slice(split + 1));
  }
  return values;
};

/** The repository a gh/glab call names itself (`-R`, an API path, GH_REPO), or "". */
const explicitRepo = (gh: boolean, named: string, env: Record<string, string>): string =>
  named || (gh ? (env.GH_REPO ?? process.env.GH_REPO ?? "") : "");

/**
 * Why a raw command the grants govern does not run (#589), or null: a push
 * of branches (push) or tags (release), a PR/MR create or edit (pr), a
 * forge release (release), a merge (merge). Local commands are never judged.
 */
const grantRefusal = (
  action: RawAction,
  repo: Repo,
  invocation: RawInvocation,
  cache: ConfigCache,
): string | null => {
  const env = invocation.env ?? {};
  const kinds: GrantKind[] = [];
  let target: LazyTarget = () =>
    forgeRepo(
      action.kind !== "commit" && "forge" in action && action.forge === "gh",
      ("repo" in action && action.repo) || "",
      env,
      gitConfig(repo.dir, invocation, cache),
      repo.branch,
      repo.dir,
    );
  if (action.kind === "push") {
    target = () => {
      const config = gitConfig(repo.dir, invocation, cache);
      const remote = action.remote ?? pushRemoteOf(config, repo.branch) ?? "origin";
      if (action.transport || /[$`]/.test(remote))
        return Error("--receive-pack or the shell decides it");
      const replay = (invocation.config ?? []).filter(
        (item, at, all) => !item.startsWith("--git-dir") && all[at - 1] !== "--git-dir",
      );
      return pushTarget(
        repo.dir,
        config.has(`remote.${remote}.url`) ? remote : rewrittenUrl(remote, config),
        { config: replay, env },
      );
    };
    if (
      action.targets.some((name) => !name || !localTag(repo, name)) ||
      action.allBranches ||
      action.mirror ||
      action.globs ||
      action.matching
    )
      kinds.push("push");
    if (
      action.tags ||
      action.allTags ||
      action.mirror ||
      action.targets.some((name) => name && localTag(repo, name))
    )
      kinds.push("release");
  } else if (action.kind === "merge") kinds.push("merge");
  else if (action.kind === "pr-create") kinds.push("pr");
  else if (action.kind === "forge") kinds.push(action.grant);
  else if (action.kind === "ref-write")
    kinds.push(
      ...(action.branch ? ["push" as const] : []),
      ...(action.tag ? ["release" as const] : []),
      ...(action.unread ? ["merge" as const] : []),
    );
  for (const kind of kinds) {
    const denied = rawGrantDenial(repo.dir, kind, target);
    if (denied)
      return `${action.kind === "merge" ? `${refusal(action, null)} ` : ""}workit: raw ${quote(invocation.tool)} here needs the ${kind} grant: ${denied.error}. ${denied.unblock}; meanwhile ${quote(kind === "push" ? "workit git push" : kind === "release" ? "workit git push --release" : `workit pr ${kind === "pr" ? "create" : kind}`)} says what is allowed.${action.kind === "push" ? everyTag(action, repo.dir) : ""}`;
  }
  return null;
};

/** A repository with no ref at all (a fresh `git init`), as `workit git commit` judges a root commit: read from the git dir. */
const noRefs = (repo: Repo): boolean => {
  const common = path.dirname(repo.location.dir);
  const holds = (dir: string): boolean => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .some(
          (entry) => entry.isFile() || (entry.isDirectory() && holds(path.join(dir, entry.name))),
        );
    } catch {
      return false;
    }
  };
  try {
    if (/ refs\//.test(fs.readFileSync(path.join(common, "packed-refs"), "utf8"))) return false;
  } catch {}
  return fs.existsSync(path.join(common, "refs")) && !holds(path.join(common, "refs"));
};

/** A local tag `name` (`git push origin v1.0` pushes the tag): read from the git dir. */
const localTag = (repo: Repo, name: string): boolean => {
  const common = path.dirname(repo.location.dir);
  try {
    return (
      fs.existsSync(path.join(common, "refs/tags", name)) ||
      fs.readFileSync(path.join(common, "packed-refs"), "utf8").includes(` refs/tags/${name}\n`)
    );
  } catch {
    return false;
  }
};

const deny = (reason: string): HookDecision => ({
  kind: "deny",
  reason,
  unblock: null,
});

const blindRedirect = (from: string): string =>
  `workit: ${quote(from)} sends this push to a repository the shell hook cannot read, so it does not run. ${from.startsWith("-") ? `Drop ${quote(from)}` : `Unset ${from}`}, or cd into the repository and push with ${quote("workit git push")}.`;

/**
 * A command the shell hook could not analyze is refused, not waved through:
 * an agent-written command that defeats the parser could hide anything.
 */
const SPLIT_IT =
  "Split it into simpler commands (no deeply nested substitutions or huge brace lists) and run them one at a time.";

export const analysisDenial = (error: ShellAnalysisError): HookDecision => ({
  kind: "deny",
  // Hosts show the reason alone: it carries the unblock too.
  reason: `workit: the shell hook could not analyze this command (${error.message}), so it does not run. ${SPLIT_IT}`,
  unblock: SPLIT_IT,
});

// ---------------------------------------------------------------------------
// recording raw commits (B2)

/** The marker key for a shell call whose host sends no post-tool event. */
export const NEXT_COMMAND = "next";
/** A marker older than this is a command that never reported back. */
const MARKER_TTL_SECONDS = 3_600;

type Marker = { head: string | null; at: number };

const markerFile = (repo: Repo, session: string, key: string) =>
  path.join(
    repo.location.dir,
    "hooks",
    `commit-${createHash("sha256").update(`${session}\0${key}`).digest("hex").slice(0, 32)}.json`,
  );

/** The marker key of one shell call: its tool-use id, else the command. */
export const callKey = (toolUseId: string | null, command: string): string =>
  toolUseId ?? `cmd:${createHash("sha256").update(command).digest("hex")}`;

/**
 * Before a shell call that runs a raw `git commit` in a Workit workspace:
 * note HEAD and the time in that repository's store, under the session and
 * `key`. Never throws.
 */
export function noteRawCommit(input: HookInput, command: string, key: string): void {
  try {
    if (!input.session.id || !/\bcommit\b/.test(command)) return;
    const at = Math.floor(Date.now() / 1000);
    for (const { action, repo } of actionsIn(input.cwd, command, dialectOf(input))) {
      if (action.kind !== "commit") continue;
      const file = markerFile(repo, input.session.id, key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ head: headSha(repo), at } satisfies Marker)}\n`);
    }
  } catch {
    // Fail open: a missing marker only loses this record.
  }
}

type HeadCommit = {
  sha: string;
  committed: number;
  subject: string;
  trailer: string | null;
};

const headCommit = (dir: string): HeadCommit | null => {
  const run = spawnSync(
    "git",
    [
      "log",
      "-1",
      "--format=%H%x1f%ct%x1f%s%x1f%(trailers:key=Workit-Session,valueonly,separator=%x2c)",
    ],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        LC_ALL: "C",
      },
    },
  );
  const [sha, committed, subject = "", trailer = ""] = (
    run.status === 0 ? run.stdout.trim() : ""
  ).split("\x1f");
  return sha && /^[0-9a-f]{40,64}$/.test(sha)
    ? {
        sha,
        committed: Number(committed),
        subject,
        trailer: trailer.trim() || null,
      }
    : null;
};

/**
 * Settle one marker: record HEAD for the session when HEAD moved away from
 * the noted commit, the new commit was made at or after the note, and no
 * other session claims it (a ledger row or a Workit-Session trailer).
 */
const settle = (input: HookInput, repo: Repo, file: string): void => {
  let marker: Marker;
  try {
    marker = JSON.parse(fs.readFileSync(file, "utf8")) as Marker;
  } catch {
    return;
  }
  fs.rmSync(file, { force: true });
  const session = input.session.id;
  const now = Date.now() / 1000;
  if (typeof marker.at !== "number" || now - marker.at > MARKER_TTL_SECONDS) return;
  if (!session || !repo.branch) return;
  const head = headCommit(repo.dir);
  if (!head || head.sha === marker.head || head.committed < marker.at) return;
  if (head.trailer && head.trailer !== session) return;
  const ledger = readLedger(repo.dir);
  if (!ledger.ok) return;
  const claimed = ledger.value.rows.some(
    (row) => row.type === "commit.recorded" && (row.sha === head.sha || row.head === head.sha),
  );
  if (claimed) return;
  appendHookObserved(repo.dir, {
    type: "commit.recorded",
    actor: { host: input.host, session, agentId: input.session.agentId },
    branch: repo.branch,
    head: head.sha,
    sha: head.sha,
    session,
    agentId: input.session.agentId,
    subject: head.subject.slice(0, 200),
    files: [],
    fileCount: null,
    via: "raw_shell",
  });
};

/** Post-tool: a raw `git commit` the pre-tool hook noted is recorded for the session. */
export function rawGitPost(input: HookInput, command: string, key: string): void {
  try {
    if (!input.session.id || !/\bcommit\b/.test(command)) return;
    for (const { action, repo } of actionsIn(input.cwd, command, dialectOf(input)))
      if (action.kind === "commit") settle(input, repo, markerFile(repo, input.session.id, key));
  } catch {
    // Fail open: a lost record only weakens author detection.
  }
}

/**
 * A host without a post-tool event: the session's previous raw commit in
 * the checkout it works in is settled on its next shell command (one stat
 * when nothing is pending). A commit made in another repository through
 * `cd`/`-C` is settled only when a later command runs there.
 */
export function settlePendingCommit(input: HookInput): void {
  try {
    if (!input.session.id) return;
    const repo = repoAt(input.cwd);
    if (!repo) return;
    const file = markerFile(repo, input.session.id, NEXT_COMMAND);
    if (fs.existsSync(file)) settle(input, repo, file);
  } catch {
    // Fail open.
  }
}
