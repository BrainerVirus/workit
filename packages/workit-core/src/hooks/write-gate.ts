// The before-write gate (S17). With no writer lease, a branch task's unmet
// before-write requirements (an open product choice, a missing plan) deny
// working-tree edits where the host has a pre-write hook, naming the exact
// unblock. History moves (commit, merge, rebase, stash pop) are not edits.
// Reads only the task index, one task snapshot and the ledger; never
// migrates, never captures a candidate, and fails open on any state error.
import { existsSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileSignature, TaskReader } from "../core/task-read";
import { latestJudgment, writeBlockers, type WriteBlocker } from "../core/policy/derive";
import { applicableDecision } from "../core/task-evaluation";
import {
  claimLiveSession,
  isLiveGuardExempt,
  liveConflict,
  type LiveConflict,
  type LiveDeps,
  type LiveOwner,
} from "../core/live-session";
import { grantsDir } from "../autonomy";
import { resolveConfigDir } from "../core/config";
import { SEAL_FILE } from "../core/grant-seal";
import { resolveStateDir } from "../core/logger";
import { isRepoDirKind, repoDirPath } from "../core/repo-paths";
import { workitDir } from "../core/workit-paths.mjs";
import { workspaceLiveSessionGuard } from "../core/workspaces";
import { appendHookObserved, ledgerPath } from "../ledger";
import type { HookDecision } from "./protocol";
import {
  inWorkitWorkspace,
  gitRuns,
  workitCheckTail,
  skipWorkitGlobals,
  workitInvocations,
  type RawInvocation,
  analysisDenial,
} from "./raw-git";
import { MAX_SCRIPT_DEPTH, ScriptDepthError } from "./shell-wrappers";
import { segmentsOf, type Segment, type ShellDialect } from "./shell-words";
import { unlessStopped } from "../git/run";

const NONE: HookDecision = { kind: "none" };

const CASE_INSENSITIVE = process.platform === "darwin" || process.platform === "win32";

/**
 * Where the symlink `file` points: a relative target against the real path of
 * its directory, as the OS reads it (`ld/rl` inside a linked dir); null for no symlink.
 */
const linkTarget = (file: string): string | null => {
  try {
    const to = readlinkSync(file);
    let from = path.dirname(file);
    try {
      from = realpathSync.native(from);
    } catch {
      // A directory not made yet: as spelled.
    }
    return path.resolve(from, to);
  } catch {
    return null;
  }
};

/**
 * The real path of `file`: the nearest existing ancestor resolved through
 * symlinks (macOS /var → /private/var), then the not-yet-existing rest. With
 * `dangling`, a symlink whose target does not exist yet is followed too: a
 * write through it creates that target (#837). As spelled past 40 links.
 */
const canonical = (file: string, dangling = true): string => {
  let dir = path.resolve(file);
  let rest = "";
  for (let hops = 0; ;) {
    try {
      // Native resolution also expands Windows 8.3 short names (RUNNER~1).
      return path.join(realpathSync.native(dir), rest);
    } catch {
      const link = dangling && hops <= 40 ? linkTarget(dir) : null;
      if (link !== null) {
        hops++;
        dir = path.join(link, rest);
        rest = "";
      } else if (path.dirname(dir) === dir) return path.resolve(file);
      else {
        rest = rest ? path.join(path.basename(dir), rest) : path.basename(dir);
        dir = path.dirname(dir);
      }
    }
  }
};

/**
 * Writes the gate never blocks: files outside the checkout (e.g. /tmp),
 * Markdown (*.md, *.mdx), the top-level `docs/` tree, any `plans/` directory,
 * and the plan files the task's judgment cites.
 */
const exempt = (cwd: string, root: string, file: string, plans: ReadonlySet<string>): boolean => {
  const target = canonical(path.resolve(cwd, file), false);
  if (isLiveGuardExempt(target, root)) return true;
  const fold = (value: string) => (CASE_INSENSITIVE ? value.toLowerCase() : value);
  // As before #837: a dangling symlink names the file in the checkout, not where it points.
  const relative = path.relative(fold(canonical(root, false)), fold(target));
  if (relative.startsWith("..") || path.isAbsolute(relative)) return true;
  const posix = relative.split(path.sep).join("/");
  const segments = posix.split("/");
  return (
    /\.mdx?$/i.test(posix) ||
    segments[0] === "docs" ||
    segments.includes("plans") ||
    [...plans].some((plan) => fold(plan) === posix)
  );
};

const PREFIXES = new Set(["sudo", "command", "env", "nohup", "time", "exec", "xargs", "busybox"]);
const operands = (words: string[]) => words.filter((item) => !item.startsWith("-"));

const SCRIPT_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/**
 * Past a wrapper's options, their values and numbers (`-c 0-2`, `5s`) from `at`, and with `#`
 * in its option letters its one operand (`taskset ff`, `timeout inf`); with `assigns`, past
 * `NAME=value` words too (`sudo X=1`).
 */
const pastOptions = (
  words: readonly string[],
  at: number,
  takes: string,
  assigns = false,
): number => {
  for (let operand = !takes.includes("#"); ; at++) {
    for (; at < words.length && /^-|^\d[\w.,-]*$|^\w+\+?=/.test(words[at]);) {
      if (/^\w+\+?=/.test(words[at]) && !assigns) break;
      operand ||= /^\d/.test(words[at]);
      at += words[at].length === 2 && words[at][0] === "-" && takes.includes(words[at][1]) ? 2 : 1;
    }
    if (operand || at >= words.length) return at;
    operand = true;
  }
};

/**
 * The command past leading assignments, PREFIXES (up to an `xargs`) and
 * wrappers (`timeout 5`, `nice -n 5`, `setsid`, `stdbuf -o0`, `ionice -c3`,
 * `chrt -f 1`, `taskset -c 0-2`, `npx`, `!`), with `env`'s options: `-u NAME` and `-C DIR`
 * take a value (also in a cluster, `-iu NAME`), and `-S '<line>'`, `-iS'<line>'` or
 * `--split-string[=]<line>` split the line into the command.
 */
const pastLead = (input: readonly string[]): string[] => {
  let words = [...input];
  for (let env = false; words.length && words[0] !== "xargs";) {
    const [word, next = ""] = words;
    const name = word.split(/[\\/]/).at(-1) ?? "";
    const split = env ? /^(?:-[^-S]*S|--split-string=?)(.*)$/s.exec(word) : null;
    let at = 1;
    if (split)
      words = [
        ...(split[1] || next).split(/\s+/).filter(Boolean),
        ...words.slice(split[1] ? 1 : 2),
      ];
    else if (env && word.startsWith("-"))
      words = words.slice(/^-[^-]*[uC]$|^--(?:unset|chdir)$/.test(word) ? 2 : 1);
    else if (name !== "env" && WRAPPERS[name] !== undefined)
      words = words.slice(pastOptions(words, at, WRAPPERS[name]));
    else if (PREFIXES.has(word) || /^\w+\+?=/.test(word)) words = words.slice(1);
    else break;
    env = name === "env" || (env && word.startsWith("-"));
  }
  return words;
};

/**
 * The script `workit check … -- <cmd>` runs, so the gates judge it as if it
 * ran raw: the `--shell` string, a `bash -c` script, or the argv. Other
 * workit verbs stay exempt (null).
 */
const wrappedScript = (input: string[]): string | null => {
  const words = pastLead(input);
  const tail = workitCheckTail(words);
  if (!tail) return null;
  if ("script" in tail) return tail.script;
  const script = shellScript(tail.argv);
  if (SCRIPT_SHELLS.has((tail.argv[0]?.split(/[\\/]/).at(-1) ?? "").toLowerCase()) && script)
    return script;
  return tail.argv.map(quoteWord).join(" ");
};

/** The files one simple command edits: [] none, null unknown. */
const editsOf = (input: string[]): string[] | null => {
  const words = pastLead(input);
  const [verb, ...args] = words;
  const name = (verb?.split(/[\\/]/).at(-1) ?? "").toLowerCase();
  if (!name || name === "workit" || (name === "npx" && args.some((item) => /workit/.test(item))))
    return [];
  switch (name) {
    case "touch":
    case "mkdir":
    case "rm":
    case "rmdir":
    case "tee":
    case "sponge":
    case "mv":
    case "truncate":
      return operands(args);
    case "cp":
    case "ln":
    case "install": {
      // `-t D`, `-tD`, `-st D`, `--target-directory[=]D`.
      const into = valueOf(args, /^(?:-[a-zA-Z]*t|--target-directory=?)(.*)$/s);
      if (into !== undefined) return [into];
      const files = operands(args);
      // `ln -s /a/b` makes the link `b` here.
      if (name === "ln" && files.length === 1) return [path.basename(files[0])];
      return files.length ? [files.at(-1) as string] : null;
    }
    // `mklink [/D|/H|/J] <link> <target>`: the link is the write.
    case "mklink": {
      const link = args.find((arg) => !/^\/[dhj]$/i.test(arg));
      return link ? [link] : null;
    }
    case "dd":
      return args.filter((item) => item.startsWith("of=")).map((item) => item.slice(3));
    case "sed":
    case "perl": {
      if (!args.some((item) => /^-[a-zA-Z]*i|^--in-place/.test(item))) return [];
      const scripted = args.some((item) => item === "-e" || item === "-f");
      const files: string[] = [];
      for (let index = 0; index < args.length; index++) {
        if (args[index] === "-e" || args[index] === "-f") index++;
        else if (!args[index].startsWith("-")) files.push(args[index]);
      }
      return scripted ? files : files.slice(1);
    }
    case "patch":
      return null;
    // PowerShell (Claude Code's PowerShell tool): the path parameter, else the first operand.
    case "set-content":
    case "add-content":
    case "out-file":
    case "new-item":
    case "ni":
    case "remove-item":
    case "del":
    case "copy-item":
    case "move-item": {
      // `-Path x`, `-Path:x`; a positional skips the values of `-ItemType`, `-Value`, `-Target`….
      const named = valueOf(args, /^-(?:path|filepath|literalpath|destination)(?::(.+))?$/is);
      if (
        named !== undefined ||
        args.some((item) => /^-(?:path|filepath|literalpath|destination)$/i.test(item))
      )
        return named ? [named] : null;
      const files = args.filter(
        (item, at) =>
          !item.startsWith("-") &&
          !/^-(?:itemtype|type|value|target|encoding|name)$/i.test(args[at - 1] ?? ""),
      );
      if (files.length === 0 && (name === "new-item" || name === "ni")) {
        const leaf = valueOf(args, /^-name(?::(.+))?$/is);
        if (leaf) return [leaf];
      }
      if (name === "move-item") return files.length ? files : null;
      const file = name === "copy-item" ? files.at(-1) : files[0];
      return file ? [file] : null;
    }
    case "git": {
      const sub = operands(args)[0];
      if (sub === "apply") return null;
      if (sub === "restore" || sub === "mv" || sub === "rm") return operands(args).slice(1);
      if (sub === "checkout" && args.includes("--")) return args.slice(args.indexOf("--") + 1);
      // commit, merge, rebase, stash, cherry-pick… move history, not edits.
      return [];
    }
    default:
      return [];
  }
};

/**
 * Wrappers that run their operand as the command, with the option letters that take a value
 * (`#`: one operand comes before the command).
 */
const WRAPPERS: Record<string, string> = {
  sudo: "ugCDhpRrTtU",
  doas: "uC",
  env: "uCS",
  nice: "n",
  ionice: "cnp",
  timeout: "#sk",
  chrt: "#TPD",
  taskset: "#",
  stdbuf: "ioe",
  time: "fo",
  nohup: "",
  command: "",
  exec: "a",
  setsid: "",
  builtin: "",
  "!": "",
  // `npx tsx x.ts`: the package's binary runs the script.
  npx: "p",
  bunx: "p",
};

/** A `bash -c '<script>'` (any SCRIPT_SHELLS) script, else null. */
const shellScript = (words: readonly string[]): string | null => {
  if (!SCRIPT_SHELLS.has((words[0]?.split(/[\\/]/).at(-1) ?? "").toLowerCase())) return null;
  // Options may come before `-c` (`bash --norc -c`, `sh -e -c`); the script follows it.
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (/^-[a-z]*c[a-z]*$/.test(word)) return words[index + 1] ?? null;
    if (/^[-+][oO]$/.test(word)) index++;
    else if (!/^[-+]/.test(word)) return null;
  }
  return null;
};

/** The value of the first option matching `option` (`-oX`, `-o X`, `--opt=X`, `--opt X`). */
const valueOf = (args: readonly string[], option: RegExp): string | undefined => {
  const at = args.findIndex((arg) => option.test(arg));
  return at < 0 ? undefined : option.exec(args[at])?.[1] || args[at + 1];
};

/** The files a subagent's command names as its output, beyond the edits the before-write gate counts. */
const namedOutputs = (input: readonly string[]): string[] => {
  const [verb = "", ...args] = pastLead(input);
  const files = operands(args);
  switch (verb.split(/[\\/]/).at(-1)) {
    case "unlink":
    case "shred":
    case "mkfifo":
      return files;
    case "chmod":
    case "chown":
      return files.slice(1);
    case "curl":
      return [valueOf(args, /^(?:-[a-zA-Z]*o|--output=?)(.*)$/s) ?? []].flat();
    case "wget":
      return [valueOf(args, /^(?:-[a-zA-Z]*O|--output-document=?)(.*)$/s) ?? []].flat();
    case "git": {
      // `git init <dir>`, `git clone <url> <dir>`, `git worktree add <dir>`, under a leading `-C`.
      const [base, rest] = args[0] === "-C" ? [args[1] ?? ".", args.slice(2)] : [".", args];
      const [sub, ...names] = operands(
        rest.filter(
          (_, at) =>
            !/^(?:-[bBco]|--(?:branch|depth|origin|separate-git-dir))$/.test(rest[at - 1] ?? ""),
        ),
      );
      const made = { init: names[0], clone: names[1], worktree: names[1] }[sub ?? ""];
      return [
        sub === "worktree" && names[0] !== "add" ? undefined : made,
        valueOf(rest, /^--separate-git-dir=?(.*)$/s),
      ].flatMap((file) =>
        file === undefined
          ? []
          : path.isAbsolute(homeExpanded(file))
            ? file
            : path.join(base, file),
      );
    }
    default:
      return [];
  }
};

const CONFIG_READ = /^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l|get|list)$/;
const CONFIG_WRITE =
  /^(?:--(?:unset(?:-all)?|add|replace-all|rename-section|remove-section|edit)|-e|set|unset|rename-section|remove-section|edit)$/;
const CONFIG_VALUE = /^(?:--file|-f|--blob|--type|--default|--comment)$/;

/** Whether `git config <rest>` writes (rather than reads) a value. */
export const configWrites = (rest: readonly string[]): boolean => {
  if (rest.some((arg) => CONFIG_READ.test(arg))) return false;
  if (rest.some((arg) => CONFIG_WRITE.test(arg))) return true;
  let named = 0;
  for (let index = 0; index < rest.length; index++)
    if (CONFIG_VALUE.test(rest[index])) index++;
    else if (!rest[index].startsWith("-")) named++;
  return named > 1;
};

/** A nested script, read one level deeper: past MAX_SCRIPT_DEPTH the command is unanalyzable. */
const deeper = <T>(script: T | null, depth: number): T | null => {
  if (script !== null && depth >= MAX_SCRIPT_DEPTH) throw new ScriptDepthError();
  return script;
};

/**
 * Whether a shell command recognizably edits files (redirects, `>& file`,
 * tee, sponge, touch, mkdir, cp/mv/rm, `sed -i`/`perl -i`, dd, and working-tree git: apply,
 * restore, checkout --, mv, rm). `targets` lists the files when they are all
 * known, else null. Interpreters and formatters are not detected; Workit's
 * own commands never count. Throws ScriptDepthError past MAX_SCRIPT_DEPTH.
 */
export const shellWrites = (
  command: string,
  depth = 0,
): { writes: boolean; targets: string[] | null } => {
  const { known, unknown } = writesOf(command, depth, "posix", process.platform, false);
  return {
    writes: unknown || known.length > 0,
    targets: unknown || !known.length ? null : known,
  };
};

/** Git Bash is given `C:\x\y` unquoted: `/` names the same file. */
export const gitBashPaths = (
  command: string,
  dialect: ShellDialect,
  platform: NodeJS.Platform = process.platform,
): string =>
  platform === "win32" && dialect === "posix"
    ? command.replace(/[^\s'"|;&<>()]*\\[^\s'"|;&<>()]+/g, (word) => word.replaceAll("\\", "/"))
    : command;

/**
 * The files `command` names as written, and whether it also edits ones it does not name.
 * `registry`: the registry guard's reading; else the before-write gate's (shellWrites).
 */
export const writesOf = (
  command: string,
  depth: number,
  dialect: ShellDialect,
  platform: NodeJS.Platform,
  registry: boolean,
): { known: string[]; unknown: boolean } => {
  const text = registry ? gitBashPaths(command, dialect, platform) : command;
  const known: string[] = [];
  let unknown = false;
  for (const segment of registry ? segmentsOf(text, dialect) : segmentsOf(command)) {
    const words = registry ? commandWords(segment.words) : segment.words;
    const inner = deeper(wrappedScript(words), depth);
    if (inner !== null) {
      const nested = writesOf(inner, depth + 1, "posix", platform, registry);
      unknown ||= nested.unknown;
      known.push(...nested.known);
    }
    known.push(
      ...segment.redirects.filter((item) => !/^\/dev\/(?:null|stdout|stderr|tty)$/.test(item)),
    );
    const edits = editsOf(words);
    unknown ||= edits === null;
    known.push(...(edits ?? []));
  }
  return { known, unknown };
};

type Gate = { blockers: WriteBlocker[]; root: string; plans: Set<string> };
type Cached = Gate & { key: string; planKey: string };
const cache = new Map<string, Cached>();

const planKeyOf = (root: string, plans: Iterable<string>) =>
  [...plans].map((file) => fileSignature(path.resolve(root, file)) ?? "-").join("\0");

/** Unmet, unwaived before-write requirements of the checkout branch's open task. */
const gateFor = (cwd: string): Gate | null => {
  const store = new TaskReader(cwd);
  const listed = store.listTaskIndex();
  if (!listed.ok) return null;
  const key = store.currentKey();
  if (!key.ok) return null;
  const entry = listed.data
    .filter((item) => item.key === key.data.key && item.status !== "closed")
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
  if (!entry) return { blockers: [], root: store.root, plans: new Set() };
  const ledger = ledgerPath(store.root);
  const cacheKey = `${entry.id}\0${entry.revision}\0${(ledger.ok && fileSignature(ledger.value)) || "-"}`;
  const hit = cache.get(store.root);
  // A cited plan created or edited since changes the answer (long-lived hosts).
  if (hit && hit.key === cacheKey && hit.planKey === planKeyOf(store.root, hit.plans)) return hit;
  const task = store.readTask(entry.id);
  if (!task.ok) return null;
  const workspace = store.readWorkspace();
  const plans = new Set(
    (latestJudgment(task.data)?.refs ?? []).flatMap((ref) =>
      ref.kind === "file" ? [ref.path] : [],
    ),
  );
  // An approved limitation clears a waivable requirement, as at close.
  const blockers = writeBlockers(task.data, store.root).filter((blocker) => {
    const requirement = task.data.policy?.requirements.find(
      (item) => item.ruleId === blocker.ruleId && item.before === "write",
    );
    return !(
      requirement?.acceptanceAllowed &&
      workspace.ok &&
      workspace.data &&
      applicableDecision(task.data, workspace.data, requirement, store.root).length > 0
    );
  });
  const gate: Cached = {
    blockers,
    root: store.root,
    plans,
    key: cacheKey,
    planKey: planKeyOf(store.root, plans),
  };
  cache.set(store.root, gate);
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
  return gate;
};

// --- the live-session guard (#274) ------------------------------------------

/** git subcommands that change a checkout's files, index or HEAD. */
const MUTATING_GIT = new Set([
  "add",
  "am",
  "apply",
  "checkout",
  "cherry-pick",
  "clean",
  "commit",
  "merge",
  "mv",
  "pull",
  "rebase",
  "reset",
  "restore",
  "revert",
  "rm",
  "stash",
  "switch",
]);
/** Subcommands whose `-n` means `--dry-run` (for `commit`, `-n` skips hooks). */
const DRY_N = new Set(["add", "clean", "rm", "mv"]);
/** `workit git` verbs that commit, move HEAD or change the index in the checkout. */
const MUTATING_WORKIT_GIT = new Set(["commit", "branch", "stage", "unstage"]);

/** A placeholder file name that stands for its directory (an unknown write, a git command). */
export const DIR_TARGET = ".workit-live-target";

/**
 * The placeholders each target list holds, so a real file that carries a
 * placeholder's name is told apart from one; `collecting` gathers them while
 * one analysis runs.
 */
const PLACEHOLDERS = new WeakMap<readonly string[], ReadonlySet<string>>();
let collecting: Set<string> | null = null;

/** `dir`'s placeholder `name`, recorded as one for the analysis running. */
const placeholderIn = (dir: string, name: string): string => {
  const target = path.join(dir, name);
  collecting?.add(target);
  return target;
};

/** `make()`'s target list, with the placeholders made while it ran recorded for it. */
const recording = (make: () => string[]): string[] => {
  const outer = collecting;
  const found = new Set<string>();
  collecting = found;
  try {
    const targets = make();
    PLACEHOLDERS.set(targets, found);
    for (const target of found) outer?.add(target);
    return targets;
  } finally {
    collecting = outer;
  }
};

/** The placeholders (not files a command names) in a list `shellMutationTargets` or `liveTargets` returned. */
export const placeholdersOf = (targets: readonly string[]): ReadonlySet<string> =>
  PLACEHOLDERS.get(targets) ?? new Set();

/** A one-command override: `WORKIT_LIVE_SESSION=override <command>`. */
const OVERRIDE = "WORKIT_LIVE_SESSION=override";

/** Only asks for help or a dry run: changes nothing. */
const inert = (args: readonly string[], sub: string): boolean =>
  args.some(
    (arg) =>
      arg === "--help" ||
      arg === "-h" ||
      arg === "--dry-run" ||
      (DRY_N.has(sub) && /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg) && !arg.startsWith("--")),
  );

/** The directories mutating git commands in `command`, run in `cwd`, change; one that cannot be known is skipped. */
const gitMutationDirs = (cwd: string, command: string, dialect: ShellDialect): string[] => {
  let invocations: readonly RawInvocation[];
  try {
    invocations = gitRuns(command, dialect);
  } catch (error) {
    unlessStopped(error);
    return [];
  }
  return invocations.flatMap((invocation) => {
    if (invocation.tool !== "git" || invocation.dir === undefined) return [];
    const at = invocation.args.findIndex((arg) => !arg.startsWith("-"));
    const sub = invocation.args[at] ?? "";
    const rest = invocation.args.slice(at + 1);
    if (!MUTATING_GIT.has(sub) || inert(rest, sub)) return [];
    // `git stash list|show` only reads.
    if (sub === "stash" && ["list", "show"].includes(rest[0] ?? "")) return [];
    return [path.resolve(cwd, invocation.dir ?? ".")];
  });
};

const CD = new Set(["cd", "chdir", "set-location", "sl"]);
const PUSHD = new Set(["pushd", "push-location"]);
const POPD = new Set(["popd", "pop-location"]);

/**
 * A `cd` operand resolved against `dir`; undefined when it cannot be known.
 */
const cdInto = (
  dir: string | undefined,
  words: string[],
  vars: ReadonlyMap<string, string>,
): string | undefined => {
  const found = words.slice(1).find((word) => !word.startsWith("-") || word === "-");
  const named = found === undefined ? undefined : expandVars(found, vars);
  // Only a leading `~` or `$HOME` expands; a mid-path `~` is literal (Windows 8.3
  // short names like RUNNER~1).
  const target = named === undefined ? undefined : homeExpanded(named);
  if (dir === undefined || target === "-" || (target && /^~|[$`*?]/.test(target))) return undefined;
  return target === undefined ? os.homedir() : path.resolve(dir, target);
};

const quoteWord = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/**
 * `$NAME` and `${NAME}` replaced by the value a same-command assignment gave
 * it. A name the command never assigned stays as written.
 */
const expandVars = (text: string, vars: ReadonlyMap<string, string>): string =>
  vars.size === 0 || !text.includes("$")
    ? text
    : text.replace(/\$(?:(\w+)|\{(\w+)\})/g, (whole, bare?: string, braced?: string) => {
        const value = vars.get(bare ?? braced ?? "");
        return value === undefined ? whole : value;
      });

const DECLARERS = new Set(["export", "declare", "typeset", "local", "readonly"]);

/** The `NAME=value` assignments a segment makes to the shell itself (alone, or after `export`). */
const assignmentsOf = (words: readonly string[]): Array<[string, string]> => {
  const first = words.findIndex((word) => !/^\w+\+?=/.test(word));
  const named =
    first < 0
      ? words
      : first === 0 && DECLARERS.has(words[0])
        ? words.slice(1).filter((word) => !word.startsWith("-"))
        : [];
  return named.flatMap((word) => {
    const match = /^(\w+)=(.*)$/s.exec(word);
    return match && /^[A-Za-z_]/.test(match[1]) ? [[match[1], match[2]] as [string, string]] : [];
  });
};

/** `words` without the leading `do`, `then`, `else`… that only introduce the command. */
const commandWords = (words: readonly string[]): string[] => {
  let start = 0;
  // `function name { … }`: the name is not the command.
  while (start < words.length && COMPOUND.has(words[start]))
    if (words[start++] === "function") start++;
  return words.slice(start);
};

/** Commands that can set any variable, whatever their arguments name: no variable is trusted after one. */
const REBINDS_ANY = new Set([
  "source",
  ".",
  "eval",
  "trap",
  "alias",
  "declare",
  "typeset",
  "local",
]);

const BINDERS = new Set([
  "read",
  "mapfile",
  "readarray",
  "printf",
  "getopts",
  "unset",
  "eval",
  "let",
  "set",
  "source",
  ".",
  "declare",
  "typeset",
  "local",
  "readonly",
  "export",
  "builtin",
  "command",
]);
const COMPOUND = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "{",
  "}",
]);

/** Keywords that open and close a compound body; `case`, `select` and functions are not followed. */
const OPENS = new Set(["if", "for", "while", "until", "{"]);
const CLOSES = new Set(["fi", "done", "}"]);
const UNFOLLOWED = new Set(["case", "esac", "select", "function"]);
/** Words before the command that leave it the command: `builtin eval` is still `eval`. */
const TRANSPARENT = new Set(["builtin", "command", "time", "!"]);

/**
 * Which variables a command's assignments may not be trusted for: none at all
 * after `case`, `select`, a function or a command that can set any variable
 * (`eval`, `source`, `declare`…) (`all`); else the names assigned inside a
 * loop or conditional body, and the names a conditional or non-plain
 * assignment (`+=`, `a[i]=`), a binder (`read`, `unset`, `declare -n`,
 * `printf -v`…) or `${N:=…}` can change. A `for` variable is followed
 * apart, in `segmentTargets`. Only a plain `NAME=literal` that runs in
 * sequence, or `export NAME=literal`, is substituted. None is after an IFS
 * assignment.
 */
const untrustedVars = (
  segments: readonly Segment[],
): { all: boolean; names: ReadonlySet<string> } => {
  const names = new Set<string>();
  let all = false;
  let depth = 0;
  const poison = (text: string) => {
    for (const match of text.matchAll(/[A-Za-z_]\w*/g)) names.add(match[0]);
  };
  for (const segment of segments) {
    let start = 0;
    for (; start < segment.words.length && COMPOUND.has(segment.words[start]); start++) {
      const keyword = segment.words[start];
      if (UNFOLLOWED.has(keyword)) all = true;
      if (OPENS.has(keyword)) depth++;
      else if (CLOSES.has(keyword)) depth = Math.max(0, depth - 1);
    }
    const words = segment.words.slice(start);
    // A changed IFS splits every expansion where it likes, except in a `read` it prefixes.
    const at = words.findIndex((word) => !/^\w+\+?=/.test(word));
    const ifs = (word: string) => /\bIFS\b/.test(word);
    if (
      segment.subs?.some(ifs) ||
      words.some((w, i) => ifs(w) && !(i < at && words[at] === "read"))
    )
      all = true;
    if (depth > 0) for (const [key] of assignmentsOf(words)) names.add(key);
    const lead = words.findIndex((word) => !/^\w+\+?=|^\w+\[.*\]\+?=/.test(word));
    const first = lead < 0 ? undefined : words[lead];
    let command = lead;
    while (command >= 0 && TRANSPARENT.has(words[command] ?? "")) command++;
    if (command >= 0 && REBINDS_ANY.has(words[command] ?? "")) all = true;
    if (command >= 0 && UNFOLLOWED.has(words[command] ?? "")) all = true;
    for (const word of words)
      for (const match of word.matchAll(/\$\{(\w+)(?:\[[^\]]*\])?:?[=]/g)) names.add(match[1]);
    const assigned = lead < 0 ? words : first === "export" ? words.slice(lead + 1) : [];
    const plainOnly = assigned.every((word) => /^\w+=/.test(word) || word === "export");
    if (segment.conditional || (!plainOnly && lead < 0))
      for (const word of assigned) poison(word.split("=")[0]);
    if (lead >= 0 && words.slice(lead).some((word) => BINDERS.has(word))) {
      const flagged = words.slice(lead + 1).some((word) => word.startsWith("-"));
      const plainExport = first === "export" && !flagged;
      if (!plainExport) poison(words.slice(lead).join(" "));
      else if (segment.conditional) poison(words.slice(lead).join(" "));
    }
    if (words.some((word) => /^\w+\+=/.test(word)))
      for (const word of words) if (/^\w+\+=/.test(word)) poison(word.split("+")[0]);
  }
  return { all, names };
};

const REFERENCE = /\$\{(\w+)[^}]*\}|\$(\w+)|\$\([^)]*\)?|`[^`]*`?/g;

/** The variable references and substitutions left in `text`, as written (`$T`, `$(cat f)`). */
const unresolvedRefs = (text: string): string[] => [
  ...new Set(
    [...text.matchAll(REFERENCE)].map((match) => {
      const name = match[1] ?? match[2];
      return name === undefined ? match[0] : `$${name}`;
    }),
  ),
];

/** Literal-pattern parameter operators: `/`, `//`, `%`, `%%`, `#`, `##`; null for any other. */
const applyOperator = (value: string, operator: string): string | null => {
  if (operator === "") return value;
  const swap = /^(\/\/?)([^/*?[\]]+)\/([^*?[\]]*)$/.exec(operator);
  if (swap)
    return swap[1] === "//" ? value.replaceAll(swap[2], swap[3]) : value.replace(swap[2], swap[3]);
  const trim = /^(%%?|##?)([^*?[\]]*)$/.exec(operator);
  if (!trim) return null;
  if (trim[1].startsWith("%"))
    return value.endsWith(trim[2]) ? value.slice(0, value.length - trim[2].length) : value;
  return value.startsWith(trim[2]) ? value.slice(trim[2].length) : value;
};

/** One word expands to at most this many texts; past it, the reference stays unresolved. */
const MAX_EXPANSIONS = 16;

/**
 * Every text `text` may expand to: each `$NAME`, `${NAME}` or literal
 * `${NAME/a/b}`-style reference replaced by the value an assignment gave it,
 * or by each word of the `for` list it loops over. Other references stay as
 * written.
 */
const expansions = (
  text: string,
  vars: ReadonlyMap<string, string>,
  loops: ReadonlyMap<string, readonly string[]>,
): string[] => {
  if (!text.includes("$")) return [text];
  let results = [""];
  let last = 0;
  for (const match of text.matchAll(/\$\{(\w+)([^}]*)\}|\$(\w+)/g)) {
    const name = match[1] ?? match[3];
    const literal = text.slice(last, match.index);
    last = match.index + match[0].length;
    const value = vars.get(name);
    const values = loops.get(name) ?? (value === undefined ? null : [value]);
    // `${NAME:-default}` (and `-`, `=`, `:=`): the default, itself expanded, for an empty value.
    const fallback = /^:?[-=](.*)$/s.exec(match[2] ?? "")?.[1];
    const applied = values?.flatMap((item) =>
      fallback === undefined
        ? [applyOperator(item, match[2] ?? "")]
        : item === ""
          ? expansions(fallback, vars, loops)
          : [item],
    );
    const fits = applied && results.length * applied.length <= MAX_EXPANSIONS;
    results =
      fits && applied.every((item) => item !== null)
        ? results.flatMap((prefix) => applied.map((item) => prefix + literal + item))
        : results.map((prefix) => prefix + literal + match[0]);
  }
  return results.map((prefix) => prefix + text.slice(last));
};

/**
 * The path `$(mktemp [-d] [-p DIR|-t] [TEMPLATE])` prints: TEMPLATE under DIR,
 * the temp dir, or (no `-p`/`-t`) the directory it runs in; null for any
 * other value.
 */
const mktempPath = (value: string, dir: string | undefined): string | null => {
  const match = /^\$\(\s*mktemp\b([^()`$]*)\)$/.exec(value.trim());
  if (!match) return null;
  const args = match[1]
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((arg) => arg.replace(/^(["'])(.*)\1$/, "$2"));
  let base: string | null = null;
  let template: string | undefined;
  let temp = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-p" || arg === "--tmpdir") {
      if (arg === "-p") base = args[++index] ?? null;
      else temp = true;
      if (arg === "-p" && base === null) return null;
    } else if (arg.startsWith("--tmpdir=")) base = arg.slice("--tmpdir=".length);
    else if (arg === "-t") temp = true;
    else if (!arg.startsWith("-")) template = arg;
  }
  if (base === null && (temp || template === undefined)) base = os.tmpdir();
  const name = homeExpanded(template ?? "tmp.XXXXXXXXXX");
  if (path.isAbsolute(name)) return name;
  const from = base === null ? dir : homeExpanded(base);
  if (from === undefined || (!path.isAbsolute(from) && dir === undefined)) return null;
  return path.resolve(dir ?? from, from, name);
};

const SAFE_WORKIT_DIR_KINDS = new Set([
  "notes",
  "handoffs",
  "plans",
  "retros",
  "state",
  "cache",
  "runtime",
]);

/**
 * The path `$(workit dir <kind>)` or `` `workit dir <kind>` `` prints (read-only,
 * never creating directories), for Workit's non-privileged working directories
 * (`notes|handoffs|plans|retros|state|cache|runtime`); null for anything else.
 */
const resolveWorkitDirSub = (expr: string, dir: string | undefined): string | null => {
  const match = /^(?:\$\(\s*([^()`$]+?)\s*\)|`\s*([^()`$]+?)\s*`)$/.exec(expr.trim());
  const inner = (match?.[1] ?? match?.[2])?.trim();
  if (!inner) return null;
  const rawWords = inner
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
  if (rawWords[0] !== "workit") return null;
  let cwdArg: string | null = null;
  const positional: string[] = [];
  for (let index = 1; index < rawWords.length; index++) {
    const word = rawWords[index];
    if (word === "--cwd") cwdArg = rawWords[++index] ?? null;
    else if (word.startsWith("--cwd=")) cwdArg = word.slice("--cwd=".length);
    else if (!word.startsWith("-")) positional.push(word);
  }
  if (positional.length !== 2 || positional[0] !== "dir") return null;
  const kind = positional[1];
  if (!SAFE_WORKIT_DIR_KINDS.has(kind)) return null;
  if (isRepoDirKind(kind)) {
    const base = cwdArg ? homeExpanded(cwdArg) : dir;
    if (!base) return null;
    const runDir = path.isAbsolute(base) ? base : dir ? path.resolve(dir, base) : null;
    if (!runDir) return null;
    const resolved = repoDirPath(kind, runDir);
    return resolved instanceof Error ? null : resolved;
  }
  return workitDir(kind as "state" | "cache" | "runtime");
};

const WORKIT_DIR_SUB = /\$\(\s*workit\b[^()`$]*\)|`\s*workit\b[^()`$]*`/g;

/** Expand inline `$(workit dir <kind>)` / `` `workit dir <kind>` `` inside a path word. */
const expandWorkitDir = (text: string, dir: string | undefined): string =>
  text.includes("workit")
    ? text.replace(WORKIT_DIR_SUB, (whole) => resolveWorkitDirSub(whole, dir) ?? whole)
    : text;

/** A leading `~`, `$HOME` or `${HOME}` the shell would expand. */
const homeExpanded = (file: string): string => {
  const match = /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/.exec(file);
  return match ? (process.env.HOME || os.homedir()) + file.slice(match[0].length) : file;
};

/**
 * Per top-level segment, the files it writes (redirects, `touch`, `rm`,
 * `sed -i`…) and `workit git commit|branch|stage|unstage`, resolved against the
 * directory that segment runs in (`cd`, `pushd`/`popd`, `( … )` groups). A
 * relative target in an unknown directory is skipped. `confined` (a
 * subagent's confinement) also reads one `sh -c '…'` script and the output
 * files of a few more commands (`chmod`, `curl -o`).
 */
const segmentTargets = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
  depth = 0,
  confined = false,
  inherited: ReadonlyMap<string, string> = new Map(),
): string[] => {
  const targets: string[] = [];
  let dir: string | undefined = cwd;
  let stack: Array<string | undefined> = [];
  const segments = segmentsOf(command, dialect);
  const untrusted = untrustedVars(segments);
  let vars = new Map(
    untrusted.all ? [] : [...inherited].filter(([key]) => !untrusted.names.has(key)),
  );
  let loops = new Map<string, string[]>();
  let nesting = 0;
  const groups: Array<{
    dir: string | undefined;
    stack: Array<string | undefined>;
    vars: Map<string, string>;
    loops: Map<string, string[]>;
  }> = [];
  const atAll = (file: string, base: string | undefined = dir): string[] =>
    expansions(expandWorkitDir(file, base), vars, loops).flatMap((text) => {
      const home = homeExpanded(text);
      if (path.isAbsolute(home)) return [home];
      return base === undefined ? [] : [resolvedUnder(base, home)];
    });
  // A `for` word Workit can know: whitespace or a glob in it (even quoted) splits `$name`.
  const listWord = (word: string): string | null =>
    unresolvedRefs(word).length > 0 || /[\s*?[]/.test(word) ? null : word;
  /** The words a `for` list item built from variables stands for; null for any it cannot know. */
  const listWords = (item: string): Array<string | null> =>
    expansions(item, vars, loops).map((text) => listWord(homeExpanded(text)));
  // `$PWD` names the directory a literal `cd` moved to when that `cd` starts its own
  // `;` or newline segment (`plain`) and lands in a directory that exists; a CDPATH
  // or a function (`f() …`, which may be `cd`) leaves it unknown.
  const redefined =
    untrusted.all ||
    Boolean(process.env.CDPATH) ||
    /\bCDPATH\b/.test(command) ||
    segments.some(
      (s, i) =>
        s.words.length > 0 &&
        segments[i + 1]?.group === "open" &&
        segments[i + 2]?.group === "close",
    );
  const moved = (plain: boolean) => {
    if (
      plain &&
      !redefined &&
      !untrusted.names.has("PWD") &&
      dir !== undefined &&
      statSync(dir, { throwIfNoEntry: false })?.isDirectory()
    )
      vars.set("PWD", dir);
    else vars.delete("PWD");
  };
  const lost = () => {
    dir = undefined;
    stack = [];
    moved(false);
  };
  const assigned = (value: string): string | null => {
    const made = mktempPath(value, dir);
    if (made !== null) return made;
    const workitPath = resolveWorkitDirSub(value, dir);
    if (workitPath !== null) return workitPath;
    // `$(pwd)` prints the directory it runs in, when Workit knows it.
    if (/^(?:\$\(\s*pwd\s*\)|`pwd`)$/.test(value) && !redefined) return dir ?? null;
    const all = expansions(value, vars, loops).map(homeExpanded);
    return all.length === 1 && unresolvedRefs(all[0]).length === 0 ? all[0] : null;
  };
  for (const segment of segments) {
    if (segment.group === "open") {
      groups.push({
        dir,
        stack: [...stack],
        vars: new Map(vars),
        loops: new Map(loops),
      });
      continue;
    }
    if (segment.group === "close") {
      const saved = groups.pop();
      if (saved) ({ dir, stack, vars, loops } = saved);
      continue;
    }
    const body = commandWords(segment.words);
    const keywords = segment.words.length - body.length;
    for (const keyword of segment.words.slice(0, keywords))
      if (OPENS.has(keyword)) nesting++;
      else if (CLOSES.has(keyword)) nesting = Math.max(0, nesting - 1);
    const loop = segment.words.slice(0, keywords).lastIndexOf("for");
    if (loop >= 0) {
      const [name = "", keyword, ...items] = segment.words.slice(loop + 1);
      const expanding = new Set(segment.expands ?? []);
      const list = items.flatMap((item, index) =>
        expanding.has(loop + 3 + index) ? listWords(item) : [listWord(homeExpanded(item))],
      );
      vars.delete(name);
      if (
        keyword === "in" &&
        list.length <= MAX_EXPANSIONS &&
        !list.includes(null) &&
        !untrusted.all &&
        !untrusted.names.has(name)
      )
        loops.set(name, list as string[]);
      else loops.delete(name);
      continue;
    }
    const lead = body.findIndex((word) => !/^\w+\+?=/.test(word));
    const words = lead < 0 ? [] : body.slice(lead);
    if (!segment.conditional && !untrusted.all)
      for (const [key, value] of assignmentsOf(segment.words))
        if (!untrusted.names.has(key)) {
          loops.delete(key);
          const resolved = assigned(value);
          if (resolved === null) vars.delete(key);
          else vars.set(key, resolved);
        }
    const moving = (word = "") => {
      const verb = (word.split(/[\\/]/).at(-1) ?? "").toLowerCase();
      return CD.has(verb) || PUSHD.has(verb) || POPD.has(verb);
    };
    const name = (words[0]?.split(/[\\/]/).at(-1) ?? "").toLowerCase();
    // A directory change inside a loop or conditional body may or may not run.
    const moves = moving(name);
    if (moves && confined && nesting > 0) {
      lost();
      continue;
    }
    if (moves && keywords > 0) {
      moved(false);
      continue;
    }
    // `command cd`, `builtin cd`: Workit does not follow where they land.
    const wrapper = words.findIndex((word) => !TRANSPARENT.has(word) && !PREFIXES.has(word));
    if (wrapper > 0 && moving(words[wrapper])) {
      lost();
      continue;
    }
    const plain = !segment.conditional;
    if (CD.has(name)) {
      dir = cdInto(dir, words, vars);
      moved(plain);
      continue;
    }
    // `pushd` with no directory, `+N`/`-N` or an option, or `popd` with any, rotates the stack.
    const rotates = words.length < 2 || words.slice(1).some((word) => /^[-+]/.test(word));
    if (dialect === "posix" && (PUSHD.has(name) ? rotates : POPD.has(name) && words.length > 1)) {
      lost();
      continue;
    }
    if (PUSHD.has(name)) {
      stack.push(dir);
      dir = cdInto(dir, words, vars);
      moved(plain);
      continue;
    }
    if (POPD.has(name)) {
      dir = stack.pop();
      moved(plain);
      continue;
    }
    const inner = deeper(
      wrappedScript(words) ?? (confined && depth === 0 ? shellScript(pastLead(words)) : null),
      depth,
    );
    const unPwd = () => new Map([...vars].filter(([key]) => key !== "PWD"));
    if (inner !== null && dir !== undefined)
      for (const runIn of workitRunDir(dir, words, atAll))
        targets.push(
          // `$PWD` in a command run elsewhere is not this directory.
          ...segmentTargets(
            runIn,
            inner,
            "posix",
            depth + 1,
            confined,
            runIn === dir ? vars : unPwd(),
          ),
        );
    const edits = editsOf(body);
    if (edits === null) {
      if (dir !== undefined) targets.push(placeholderIn(dir, DIR_TARGET));
    }
    for (const file of [
      ...segment.redirects,
      ...(edits ?? []),
      ...(confined ? namedOutputs(body) : []),
    ])
      // PowerShell's `$null` and cmd's `nul` discard what is written to them.
      if (
        !/^\/dev\/(?:null|stdout|stderr|tty)$/.test(file) &&
        !(dialect === "powershell" && /^(?:\$null|nul)$/i.test(file))
      )
        targets.push(...atAll(file));
    if (dir !== undefined)
      for (const invocation of workitInvocations(
        (confined ? pastLead(body) : body).map(quoteWord).join(" "),
        "posix",
      )) {
        const { at: runsIn, args } = workitCwd(dir, invocation, atAll);
        if (
          args[0] === "git" &&
          MUTATING_WORKIT_GIT.has(args[1] ?? "") &&
          !inert(args.slice(2), "")
        )
          targets.push(...runsIn.map((runs) => placeholderIn(runs, DIR_TARGET)));
      }
  }
  return targets;
};

/** Where `workit check|lock run [--cwd <dir>] -- <cmd>` runs its command: `--cwd` resolved against `dir`. */
const workitRunDir = (dir: string, words: string[], resolve: Resolve): string[] => {
  for (const invocation of workitInvocations(words.map(quoteWord).join(" "), "posix")) {
    const { at, args } = workitCwd(dir, invocation, resolve);
    if (args[0] === "check" || (args[0] === "lock" && args[1] === "run")) return at;
  }
  return [dir];
};

/** Resolves a path a command names against a directory: every value it may take. */
type Resolve = (file: string, base: string) => string[];

/** A workit invocation's global `--cwd <dir>` (or `--cwd=<dir>`), resolved against `dir`. */
const workitCwd = (
  dir: string,
  args: string[],
  resolve: Resolve,
): { at: string[]; args: string[] } => {
  const { rest, cwd } = skipWorkitGlobals(args);
  return { at: cwd === null ? [dir] : resolve(cwd, dir), args: rest };
};

/**
 * Where one shell command changes files: the files it writes and, as
 * `<dir>/.workit-live-target`, each directory a mutating git or
 * `workit git commit|branch|stage|unstage` runs in or an unknown write happens in.
 * `confined`: see segmentTargets. Absolute paths; [] when the command cannot be
 * analysed (fail open), except a script nested past MAX_SCRIPT_DEPTH, which
 * throws ScriptDepthError (fail closed).
 */
export const shellMutationTargets = (
  cwd: string,
  command: string,
  dialect: ShellDialect = "posix",
  confined = false,
): string[] => {
  try {
    return recording(() => [
      ...segmentTargets(cwd, command, dialect, 0, confined),
      ...gitMutationDirs(cwd, command, dialect).map((dir) => placeholderIn(dir, DIR_TARGET)),
    ]);
  } catch (error) {
    // Past the nesting cap the command is unanalyzable.
    if (error instanceof ScriptDepthError) throw error;
    return [];
  }
};

/** The command is one simple command led by `WORKIT_LIVE_SESSION=override`. */
const overridden = (command: string, dialect: ShellDialect): boolean => {
  const segments = segmentsOf(command, dialect);
  if (segments.length !== 1 || segments[0].group || segments[0].subs?.length) return false;
  const words = segments[0].words;
  const lead = words.findIndex((word) => !/^\w+=/.test(word));
  return lead > 0 && words.slice(0, lead).includes(OVERRIDE);
};

const HOST_LABELS: Readonly<Record<string, string>> = {
  claude_code: "Claude Code",
  opencode: "OpenCode",
  codex_cli: "Codex CLI",
  codex_desktop: "Codex Desktop",
  antigravity_cli: "Antigravity CLI",
  antigravity_t3: "Antigravity (T3 Code)",
};

const ageText = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)} min`;
};

const liveDeny = ({ marker, checkout, ageMs, file }: LiveConflict): HookDecision => {
  const unblock = `Work in your own worktree (\`git worktree add <path> -b <branch>\`, or \`workit fanout worktree create <slice>\`). Only if the user confirms that session is finished: release it with \`rm '${file}'\`, or prefix one command with ${OVERRIDE}.`;
  return {
    kind: "deny",
    reason: `workit live-session guard: ${checkout} belongs to another live agent session, ${HOST_LABELS[marker.host] ?? marker.host} session ${marker.session}${marker.pid === null ? "" : ` (pid ${marker.pid})`}, last active ${ageText(ageMs)} ago. Do not edit a checkout another session is working in; read-only commands stay allowed. ${unblock}`,
    unblock,
  };
};

/**
 * One target per directory, except paths inside `.git` or `.workit-scratch`
 * which stay distinct so an exempt target (e.g. `mkdir -p .workit-scratch`)
 * never shadows a non-exempt sibling edit in the same directory (#1169).
 */
const guarded = (targets: readonly string[]): string[] => {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const distinct =
      path.basename(target) === ".workit-scratch" ||
      /(?:^|[\\/])(?:\.git|\.workit-scratch)(?:[\\/]|$)/.test(target);
    const key = distinct ? target : path.dirname(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Deny when a target's checkout belongs to another live session and its
 * workspace keeps `liveSessionGuard` on. Fails open.
 */
const liveGate = (owner: LiveOwner, targets: readonly string[], deps?: LiveDeps): HookDecision => {
  try {
    for (const target of guarded(targets)) {
      const conflict = liveConflict(target, owner, deps);
      if (conflict && workspaceLiveSessionGuard(conflict.checkout)) return liveDeny(conflict);
    }
  } catch {
    // Fail open.
  }
  return NONE;
};

const claimAll = (owner: LiveOwner, targets: readonly string[], deps?: LiveDeps): void => {
  for (const target of guarded(targets)) claimLiveSession(target, owner, deps);
};

/**
 * `file` resolved against `dir`, except that a path with a `..` part is only
 * joined: after a symlink, `..` climbs from the link's target, so the judge
 * walks it on the real filesystem instead of collapsing it here.
 */
const resolvedUnder = (dir: string, file: string): string =>
  !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)
    ? path.resolve(dir, file)
    : path.isAbsolute(file)
      ? file
      : `${dir}${path.sep}${file}`;

/** The absolute paths an edit touches: its files, or cwd itself when unknown. */
export const liveTargets = (cwd: string, paths: readonly string[] | null): string[] =>
  recording(() =>
    paths?.length
      ? paths.map((file) => resolvedUnder(cwd, file))
      : [placeholderIn(cwd, DIR_TARGET)],
  );

// --- the issued-registry, approvals and config guard (#292) ----------------

/**
 * What only Workit's hooks and the CLI write (`<state>/issued*`,
 * `<state>/approvals/`) or only the user changes (the config dir's
 * workspaces.json: grants, roles, youtrack.writes). An agent that could write
 * one would forge an issued session, a token or the user's yes, or raise its
 * own grants.
 */
type Registry = "issued" | "approvals" | "grants" | "ledger";
/** The config files only the user writes: grants and the seal that vouches for them (#819). */
const CONFIG_FILES = ["workspaces.json", SEAL_FILE];

/** The config dirs whose workspaces.json is guarded: this env's and the account home's (grants). */
const configDirs = (): string[] => [resolveConfigDir(), grantsDir()];

/** The per-clone store (store/clone-db/schema.ts) and its -wal, -shm and -journal. */
const STORE_DB = /^store\.db(?:-wal|-shm|-journal)?$/;

/**
 * Whether `file` is in a repository ledger, `<git common dir>/workit/ledger`,
 * or is its `workit/store.db*`: under a dir named `.git`, or one holding HEAD
 * and objects (a bare repository, `--separate-git-dir`). Every `workit/ledger`
 * in the path counts.
 */
export const inRepoLedger = (file: string): boolean =>
  [
    ...file.matchAll(/[\\/]workit[\\/](?:ledger|store\.db(?:-wal|-shm|-journal)?)(?=[\\/]|$)/g),
  ].some(({ index }) => {
    const gitDir = file.slice(0, index);
    return (
      /(?:^|[\\/])\.git$/.test(gitDir) ||
      (existsSync(path.join(gitDir, "HEAD")) && existsSync(path.join(gitDir, "objects")))
    );
  });

/** The first of `targets` in a guarded registry, with it. Each is read as one literal path. */
const registryTarget = (
  cwd: string,
  targets: readonly string[],
): { file: string; registry: Registry } | null => {
  const state = resolveStateDir();
  const configs = configDirs();
  for (const target of targets) {
    const file = homeExpanded(target);
    const registry =
      underRegistry(state, cwd, file, process.platform, canonical) ??
      (inRepoLedger(canonical(path.resolve(cwd, file))) ? "ledger" : null) ??
      (configs.some((dir) => underConfig(dir, cwd, file, process.platform, canonical))
        ? "grants"
        : null);
    if (registry) return { file: target, registry };
  }
  return null;
};

/**
 * The parts of `target` (resolved against `cwd`) below `dir`, or null outside
 * it. Pure over `platform`, so Windows shapes are testable anywhere: mixed `\`
 * and `/`, case, and the `/c/Users/...` form a POSIX shell on Windows uses.
 * `real` resolves symlinks and 8.3 short names (RUNNER~1) on the live platform.
 */
const partsUnder = (
  dir: string,
  cwd: string,
  target: string,
  platform: NodeJS.Platform,
  real: (file: string) => string,
): string[] | null => {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const fold = (value: string) => (win || platform === "darwin" ? value.toLowerCase() : value);
  const named = win ? target.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:") : target;
  const relative = p.relative(fold(real(p.resolve(dir))), fold(real(p.resolve(cwd, named))));
  return relative.startsWith("..") || p.isAbsolute(relative) ? null : relative.split(p.sep);
};

/**
 * Workit's per-user stores, `<state>/workit.db`, `threads.db` and `index.db`
 * with their -wal and -shm, and the hook-denial spool (also while a CLI drains
 * it, or claims one a dead run left).
 */
const EVENT_FILE =
  /^(?:(?:workit|threads|index)\.db(?:-wal|-shm)?|hook-denials\.spool(?:\.\d+){0,2})$/;

/** Which state registry `target` is or is inside: `<state>/issued*` or `<state>/approvals`. */
export const underRegistry = (
  state: string,
  cwd: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  real: (file: string) => string = (file) => file,
): Registry | null => {
  const parts = partsUnder(state, cwd, target, platform, real) ?? [];
  const first = parts[0];
  if (first?.startsWith("issued")) return "issued";
  // The verdict store, or a non-git folder's ledger (<state>/folders/<slug>/ledger).
  // Or Workit's stores and its hook-denial spool (docs/specs/events-db.md, threads.md, index-db.md).
  if (
    first === "verdicts" ||
    first === "agent-stamps" ||
    (first !== undefined && EVENT_FILE.test(first)) ||
    (first === "folders" && (parts[2] === "ledger" || STORE_DB.test(parts[2] ?? "")))
  )
    return "ledger";
  return first === "approvals" ? "approvals" : null;
};

/** Whether `target` is `<state>/issued*` or inside it (see underRegistry). */
export const underIssued = (
  state: string,
  cwd: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  real: (file: string) => string = (file) => file,
): boolean => underRegistry(state, cwd, target, platform, real) === "issued";

/**
 * Whether `target` is `<dir>/workspaces.json` or its seal (#819), or `dir`
 * itself (a copy, move or removal of the dir can replace them). Other files
 * there grant nothing.
 */
export const underConfig = (
  dir: string,
  cwd: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  real: (file: string) => string = (file) => file,
): boolean => {
  const parts = partsUnder(dir, cwd, target, platform, real);
  return parts?.length === 1 && ["", ...CONFIG_FILES].includes(parts[0]);
};

const REGISTRY_DENY: Record<Registry, { label: string; what: string; unblock: string }> = {
  issued: {
    label: "issued-registry guard",
    what: "Workit's issued-session state",
    unblock:
      "Issued ids and tokens are written only by Workit's SubagentStart hook. Run the verifier or reviewer agent so the host issues its own session; never edit the issued registries by hand.",
  },
  approvals: {
    label: "approvals guard",
    what: "Workit's host-approval state",
    unblock:
      "Approval requests and the user's yes are written only by Workit: run `workit approve <id>` as its own call so the host asks the user, or ask the user to run it in their own terminal; never edit the approvals registry by hand.",
  },
  ledger: {
    label: "ledger guard",
    what: "a Workit ledger",
    unblock: "Only the workit CLI writes it (`workit ledger …`); never edit it by hand.",
  },
  grants: {
    label: "config guard",
    what: "the user's Workit config (grants, roles, youtrack.writes)",
    unblock:
      "Only the user changes it: ask them to run `workit grant set <ws> <kind>=<value>` or `workit workspace set <ws> <key>=<value>` in a terminal outside this host. `workit grant show` and `workit workspace list` read it.",
  },
};

const registryDeny = ({ file, registry }: { file: string; registry: Registry }): HookDecision => {
  const { label, what, unblock } = REGISTRY_DENY[registry];
  return {
    kind: "deny",
    reason: `workit ${label}: ${file} is under ${what}. ${unblock}`,
    unblock,
  };
};

/**
 * Deny a working-tree edit while the branch task has unmet before-write
 * requirements. `paths` are the files the tool writes, or null when unknown
 * (a shell write, a patch whose headers cannot be read); unknown or empty
 * targets are gated, and an edit touching only exempt files is always allowed.
 * With `owner` (the hook's session), the live-session guard runs first, and
 * an allowed edit refreshes the owner's marker in each checkout it touches.
 */
export function writeGate(
  cwd: string,
  paths: readonly string[] | null,
  owner?: LiveOwner | null,
  deps?: LiveDeps,
): HookDecision {
  const forged = paths?.length ? registryTarget(cwd, paths) : null;
  if (forged) return registryDeny(forged);
  if (!owner) return beforeWriteGate(cwd, paths);
  const targets = liveTargets(cwd, paths);
  const live = liveGate(owner, targets, deps);
  if (live.kind !== "none") return live;
  const decision = beforeWriteGate(cwd, paths);
  if (decision.kind === "none") claimAll(owner, targets, deps);
  return decision;
}

/**
 * The write gates on one shell command: the registry guard on the literal
 * paths it writes, the live-session guard on its writes and mutating git
 * commands in the directories they run in, then the before-write gate on its
 * writes. A command that is only `WORKIT_LIVE_SESSION=override <command>`
 * skips the live-session guard and leaves a ledger row. An allowed mutation refreshes the owner's marker. A script
 * nested past MAX_SCRIPT_DEPTH is unanalyzable: denied.
 */
export function shellGate(
  cwd: string,
  command: string,
  owner: LiveOwner | null,
  dialect: ShellDialect = "posix",
  deps?: LiveDeps,
): HookDecision {
  try {
    return shellGates(cwd, command, owner, dialect, deps);
  } catch (error) {
    if (error instanceof ScriptDepthError) return analysisDenial(error);
    throw error;
  }
}

function shellGates(
  cwd: string,
  command: string,
  owner: LiveOwner | null,
  dialect: ShellDialect,
  deps: LiveDeps | undefined,
): HookDecision {
  const { known } = writesOf(command, 0, dialect, process.platform, true);
  // `$HOME` as the command itself sees it.
  const files = /\bHOME=/.test(command) ? known : known.map(homeExpanded);
  const forged = registryTarget(
    cwd,
    files.filter((file) => !/[$`]/.test(file)),
  );
  if (forged) return registryDeny(forged);
  const writes = shellWrites(command);
  let targets: string[] = [];
  if (owner) targets = shellMutationTargets(cwd, command, dialect);
  if (owner && targets.length) {
    const live = liveGate(owner, targets, deps);
    if (live.kind !== "none") {
      if (!overridden(command, dialect)) return live;
      noteOverride(cwd, owner, command);
    }
  }
  const decision = writes.writes ? beforeWriteGate(cwd, writes.targets) : NONE;
  if (owner && targets.length && decision.kind === "none") claimAll(owner, targets, deps);
  return decision;
}

/** A ledger row for an override that let a command past the guard (managed repositories only). */
const noteOverride = (cwd: string, owner: LiveOwner, command: string): void => {
  try {
    if (!inWorkitWorkspace(cwd)) return;
    appendHookObserved(cwd, {
      type: "live_session.override",
      actor: { host: owner.host, session: owner.session, agentId: null },
      session: owner.session,
      command: command.slice(0, 200),
    });
  } catch {
    // A note never blocks the command.
  }
};

function beforeWriteGate(cwd: string, paths: readonly string[] | null): HookDecision {
  try {
    const gate = gateFor(cwd);
    if (!gate || gate.blockers.length === 0) return NONE;
    if (paths?.length && paths.every((file) => exempt(cwd, gate.root, file, gate.plans)))
      return NONE;
    const reasons = gate.blockers.map((item) => `${item.ruleId}: ${item.reason}`).join("; ");
    return {
      kind: "deny",
      reason: `workit before-write gate: ${reasons}. Markdown, docs/, plans/ and files outside the checkout stay writable.`,
      unblock: gate.blockers[0].reason,
    };
  } catch {
    return NONE;
  }
}
