// The write gates: the registry guard (issued-session state, approvals, grants
// and Workit ledgers) and the live-session note (#274, #1514).
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claimLiveSession,
  liveConflict,
  type LiveConflict,
  type LiveDeps,
  type LiveOwner,
  tellOnce,
} from "../core/live-session";
import { grantsDir } from "../autonomy";
import { resolveConfigDir } from "../core/config";
import { SEAL_FILE } from "../core/grant-seal";
import { resolveStateDir } from "../core/logger";
import { lookup, withLookups } from "../core/lookups";
import { isRepoDirKind, repoDirPath } from "../core/repo-paths";
import { INSTALL_MARK } from "../core/program-bin.mjs";
import { workitDir } from "../core/workit-paths.mjs";
import { workspaceLiveSessionGuard } from "../core/workspaces";
import type { HookDecision } from "./protocol";
import {
  gitRuns,
  workitCheckTail,
  skipWorkitGlobals,
  workitInvocations,
  type RawInvocation,
  unreadable,
} from "./raw-git";
import { withKnown } from "./known-values";
import { settingsEnvGate } from "./settings-env";
import { MAX_SCRIPT_DEPTH, ScriptDepthError } from "./shell-wrappers";
import { segmentsOf, type Segment, type ShellDialect } from "./shell-words";
import {
  expandPath,
  fromTilde,
  inStateStore,
  reachDirs,
  reachTests,
  standsFor,
  STATE_STORES,
  unknownReach,
  type ValueOf,
  valueIn,
} from "./write-reach";
import { unlessStopped } from "../git/run";

const NONE: HookDecision = { kind: "none" };

const realOrNull = (file: string): string | null => {
  try {
    return realpathSync.native(file);
  } catch {
    return null;
  }
};

/** The real path of absolute, normalized `file`'s nearest existing ancestor, plus the rest. */
const realOf = (file: string): string => {
  let rest = "";
  for (let dir = file; ; dir = path.dirname(dir)) {
    const real = lookup(`real ${dir}`, () => realOrNull(dir));
    if (real !== null) return path.join(real, rest);
    if (path.dirname(dir) === dir) return file;
    rest = rest ? path.join(path.basename(dir), rest) : path.basename(dir);
  }
};

/** Where the symlink `file` leads, null for any other file, undefined where nothing can be seen. */
const linkAt = (file: string): string | null | undefined =>
  lookup(`link ${file}`, () => {
    try {
      const found = lstatSync(file, { throwIfNoEntry: false });
      return found && (found.isSymbolicLink() ? readlinkSync(file) : null);
    } catch {
      return undefined;
    }
  });

/**
 * Where a write to `file` lands: walked one component at a time as the OS
 * does, following each symlink (a dangling one too) before a later `..`
 * applies, so `link/../y` is judged beside the link's target. Parts that do
 * not exist yet are kept as spelled.
 */
export const canonical = (file: string): string =>
  lookup(`canonical ${file}`, () => walked(file, { chain: 40, total: 1000 }));

const walked = (file: string, hops: { chain: number; total: number }): string => {
  const start = path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`;
  const { root } = path.parse(start);
  let at = root;
  const parts = start.slice(root.length).split(/[\\/]+/);
  for (const [index, part] of parts.entries()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    const link = linkAt(next);
    if (link === undefined) {
      // Nothing below it can be seen either: only the folder it would be in has a real path.
      const spelled = path.resolve(next, `./${parts.slice(index + 1).join("/")}`);
      const below = path.relative(at, spelled);
      return below.startsWith("..") ? realOf(spelled) : path.join(realOf(at), below);
    }
    // A chain of links is capped at 40 like the OS's; the total bounds cycles through real dirs.
    if (link === null) {
      at = next;
      hops.chain = 40;
    } else if (hops.chain-- > 0 && hops.total-- > 0)
      at = walked(path.isAbsolute(link) ? link : `${at}${path.sep}${link}`, hops);
    else return path.resolve(file);
  }
  return realOf(at);
};

const PREFIXES = new Set(["sudo", "command", "env", "nohup", "time", "exec", "busybox"]);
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
 * The command past leading assignments, PREFIXES and
 * wrappers (`timeout 5`, `xargs -0`, `nice -n 5`, `setsid`, `stdbuf -o0`, `ionice -c3`,
 * `chrt -f 1`, `taskset -c 0-2`, `npx`, `!`), with `env`'s options: `-u NAME` and `-C DIR`
 * take a value (also in a cluster, `-iu NAME`), and `-S '<line>'`, `-iS'<line>'` or
 * `--split-string[=]<line>` split the line into the command.
 */
const pastLead = (input: readonly string[]): string[] => {
  let words = input;
  // Where the command is looked for: cutting `words` at each step would copy them each time.
  let from = 0;
  for (let env = false; from < words.length;) {
    const [word, next = ""] = words.slice(from, from + 2);
    const name = word.split(/[\\/]/).at(-1) ?? "";
    const split = env ? /^(?:-[^-S]*S|--split-string=?)(.*)$/s.exec(word) : null;
    if (split) {
      words = [
        ...(split[1] || next).split(/\s+/).filter(Boolean),
        ...words.slice(from + (split[1] ? 1 : 2)),
      ];
      from = 0;
    } else if (env && word.startsWith("-"))
      from += /^-[^-]*[uC]$|^--(?:unset|chdir)$/.test(word) ? 2 : 1;
    else if (name !== "env" && WRAPPERS[name] !== undefined)
      from = pastOptions(words, from + 1, WRAPPERS[name]);
    else if (PREFIXES.has(word) || /^\w+\+?=/.test(word)) from++;
    else break;
    env = name === "env" || (env && word.startsWith("-"));
  }
  return words.slice(from);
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

const DELETES = new Set(["rm", "unlink", "shred"]);

/** The command a word names. */
const nameOf = (word = ""): string => (word.split(/[\\/]/).at(-1) ?? "").toLowerCase();

/** Whether `rm` with `args` takes a folder with all it holds. */
const recursive = (args: readonly string[]) => args.some((arg) => /^--?r|^-[a-z]*r/i.test(arg));

/** The word after each `option` of a `find` that it does not negate (`! -name .git`). */
const asked = (args: readonly string[], option: RegExp): string[] =>
  args.filter(
    (_, at) => option.test(args[at - 1] ?? "") && !/^(?:!|-not)$/.test(args[at - 2] ?? ""),
  );

/**
 * What `find` with `args` finds, as patterns in its folders: the names it asks for, else all.
 * Nothing for one that asks only for links or for what is empty, which is no store, and for one
 * that leaves a part out by its path, which is not read.
 */
const foundBy = (args: readonly string[]): string[] => {
  if (args.some((arg) => /^-(?:i?(?:path|wholename|regex)|prune)$/.test(arg))) return [];
  const only = !args.some((arg) => /^-or?$/.test(arg));
  const links = asked(args, /^-x?type$/).includes("l");
  if (only && (links || args.includes("-empty"))) return [];
  const rest = args.slice(args.findIndex((arg) => !/^-[HLP]$/.test(arg)));
  const end = rest.findIndex((arg) => /^[-(!]/.test(arg));
  const folders = rest.slice(0, end < 0 ? undefined : end);
  const names = asked(args, /^-i?name$/);
  return (folders.length ? folders : ["."]).flatMap((folder) =>
    (names.length ? names : ["*"]).map((name) => `${folder}/${name}`),
  );
};

/** A `find` that deletes what it finds: its files, or with `whole` (`rm -r`) its folders too. */
type Find = {
  args: readonly string[];
  whole: boolean;
  /** What its `-name`, `-type` and `-maxdepth` ask for. */
  names: readonly string[];
  types: string;
  most: number;
};
const findOf = (args: readonly string[], whole: boolean): Find => ({
  args,
  whole,
  names: asked(args, /^-i?name$/),
  types: asked(args, /^-x?type$/).join(),
  most: Number(asked(args, /^-maxdepth$/)[0] ?? Infinity),
});

/** How `find` with `args` deletes what it finds (`-delete`, `-exec rm`), or null. */
const findDeletes = (args: readonly string[]): Find | null => {
  const runs = args.flatMap((arg, at) => {
    if (!/^-(?:exec|ok)(?:dir)?$/.test(arg)) return [];
    const [verb, ...rest] = pastLead(args.slice(at + 1));
    return DELETES.has(nameOf(verb)) ? [recursive(rest)] : [];
  });
  return runs.length || args.includes("-delete") ? findOf(args, runs.includes(true)) : null;
};

/**
 * Whether `find` takes `file`, or with `whole` a folder that holds it, from `folder`, which is
 * where its names, `-type` and `-maxdepth` say.
 */
const findTakes = ({ names, types, most, whole }: Find, folder: string, file: string): boolean => {
  const below = path.relative(folder, file);
  if (below.startsWith("..") || path.isAbsolute(below)) return false;
  return [path.basename(folder), ...below.split(path.sep)].some((name, at, { length }) => {
    const last = at === length - 1;
    // A step that stands for any name is read only beside the folder: deeper, it would be a guess.
    const called = (want: string) => standsFor(want, name) || (name === "*" && at === 1);
    return (
      at <= most &&
      (last || whole) &&
      (types === "" || types.includes(last ? "f" : "d")) &&
      (names.length === 0 || names.some(called))
    );
  });
};

/** `segments`, each with the `find` it deletes for, and for `xargs rm` the names printed to it. */
const withPiped = (segments: Segment[]): Array<Segment & { find?: Find }> =>
  segments.map((segment, at) => {
    if (!segment.words.some((word) => /(?:find|xargs)$/i.test(word))) return segment;
    const [verb, ...args] = pastLead(commandWords(segment.words));
    if (nameOf(verb) === "find") return { ...segment, find: findDeletes(args) ?? undefined };
    const before = segments[at - 1];
    if (!before?.pipe || !DELETES.has(nameOf(verb))) return segment;
    const [by, ...from] = pastLead(commandWords(before.words));
    const words = operands(from);
    const printed: Record<string, () => string[]> = {
      find: () => foundBy(from),
      echo: () => words,
      printf: () => words,
      // `ls <folder>` prints names without their folder.
      ls: () => (words.length ? words.filter((word) => /[*?[]/.test(word)) : ["*"]),
    };
    return {
      ...segment,
      words: segment.words.concat(printed[nameOf(by)]?.() ?? []),
      ...(nameOf(by) === "find" && { find: findOf(from, recursive(args)) }),
    };
  });

/** The files one simple command edits: [] none, null unknown. */
const editsOf = (input: string[]): string[] | null => {
  const words = pastLead(input);
  const [verb, ...args] = words;
  const name = nameOf(verb);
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
    case "unlink":
    case "shred":
      return operands(args);
    case "find":
      return findDeletes(args) ? foundBy(args) : [];
    // Its last operand, a file or a folder it writes into, unless on another machine or a dry run.
    case "rsync": {
      const files = operands(args);
      const dry = args.some((arg) => /^-[a-zA-Z]*n|^--dry-run$/.test(arg));
      return dry || files.length < 2
        ? []
        : files.slice(-1).flatMap((to) => (/^[^/\\]{2,}:/.test(to) ? [] : [to, `${to}/*`]));
    }
    case "tar": {
      const into = valueOf(args, /^(?:-C|--directory=?)(.*)$/s) ?? ".";
      const has = (mode: RegExp) =>
        args.some((arg, at) => (at === 0 || arg.startsWith("-")) && mode.test(arg));
      const prints = has(/^(?:-?[a-zA-Z]*O|--to-stdout$)/);
      return has(/^(?:-?[a-zA-Z]*x|--(?:extract|get)$)/) && !prints ? [`${into}/*`] : [];
    }
    case "sort":
      return [valueOf(args, /^(?:-[a-zA-Z]*o|--output=?)(.*)$/s) ?? []].flat();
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
  xargs: "EILPadns",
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
    if (/^[-+][a-zA-Z]*[oO]$/.test(word)) index++;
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

/** The files one simple command (`words` past its keywords) writes, and whether it edits ones it does not name. */
const writtenIn = (segment: Segment, words: string[]): { known: string[]; unknown: boolean } => {
  const edits = editsOf(words);
  return {
    known: [
      ...segment.redirects.filter((item) => !/^\/dev\/(?:null|stdout|stderr|tty)$/.test(item)),
      ...(edits ?? []),
    ],
    unknown: edits === null,
  };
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
  const found = segmentsOf(command).flatMap((segment) => {
    const inner = deeper(wrappedScript(segment.words), depth);
    const nested = inner === null ? null : shellWrites(inner, depth + 1);
    return [
      { known: nested?.targets ?? [], unknown: nested?.writes === true && !nested.targets },
      writtenIn(segment, segment.words),
    ];
  });
  const known = found.flatMap((item) => item.known);
  const unknown = found.some((item) => item.unknown);
  return {
    writes: unknown || known.length > 0,
    targets: unknown || !known.length ? null : known,
  };
};

/** Git Bash's `/c/Users` for `c:/Users`. */
const driveForm = (file: string): string => file.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:");

/** Git Bash is given `C:\x\y` unquoted: `/` names the same file. */
export const gitBashPaths = (
  command: string,
  dialect: ShellDialect,
  platform: NodeJS.Platform = process.platform,
): string =>
  platform === "win32" && dialect === "posix"
    ? // Each word once: a pattern that looks for the backslash itself reads a long one again and again.
      command.replace(/[^\s'"|;&<>()]+/g, (word) => {
        const at = word.indexOf("\\");
        return at < 0 || at === word.length - 1 ? word : word.replaceAll("\\", "/");
      })
    : command;

/** The operands a simple command deletes or moves away, folders with all they hold. */
const takenBy = (input: readonly string[]): string[] => {
  const [verb = "", ...args] = pastLead(input);
  const flag = (option: RegExp) => args.some((arg) => option.test(arg));
  const name = nameOf(verb);
  if (name === "rm" || name === "remove-item") return recursive(args) ? operands(args) : [];
  if (name === "rsync" && flag(/^--del/)) return editsOf([...input]) ?? [];
  // `mv -t <dir> …`: which operand stays is not read.
  if (name === "mv" || name === "move-item")
    return flag(/^-[a-z]*t$/) ? [] : operands(args).slice(0, -1);
  return [];
};

/** The names `command` gives a value: `X=`, `for X in` and each word after a `read`. */
const namesSet = (command: string, dialect: ShellDialect): Set<string> => {
  const given = dialect === "powershell" ? /\b\w+(?=\s*\+?=|\s+in\b)/g : /\b\w+(?=\+?=|\s+in\b)/g;
  const read = command.split(/[;&|\n]/).flatMap((part) => {
    const at = part.search(/\bread\b/);
    return at < 0 ? [] : [...part.slice(at + "read".length).matchAll(/(?<![${])\b\w+/g)];
  });
  return new Set([...command.matchAll(given), ...read].map(([name]) => name));
};

/**
 * What the variables of `command` hold where it is read: the environment's value, or `null`
 * for one the command sets itself (`X=`, `for X in`, `read X`), whose value is not read.
 */
const valuesOf = (command: string, dialect: ShellDialect, outer: ValueOf): ValueOf => {
  let own: Set<string> | null = null;
  const sets = (name: string) => (own ??= namesSet(command, dialect)).has(name);
  return (name) => (/^\d/.test(name) || sets(name) ? null : outer(name));
};

/**
 * A write whose words alone do not tell its file: a pattern, a folder taken whole, an unknown
 * variable, or the folder a `find` deletes in.
 */
type WideWrite = { file: string; takes: boolean; find?: Find };

/** The most directories a command's moves are followed to; the latest are kept. */
const MAX_DIRS = 32;
/** A folder's path longer than this is kept by the folder it leads to. */
const MAX_PATH = 1024;
/** The same for one that is not there: no guarded folder is below it. */
const MAX_GONE = 256;

/**
 * `dir` in a form short enough to read again for each word after it: a long path that exists is
 * the folder it leads to (links and `..` can spell any folder long), one that does not is its
 * plain reading, and null past MAX_PATH or MAX_GONE, where no guarded folder is.
 */
const shortDir = (dir: string): string | null => {
  if (dir.length <= MAX_GONE) return dir;
  // Nothing is below a folder that is not there: many moves share the one above them.
  const above = path.dirname(dir);
  const real = lookup(`real ${above}`, () => realOrNull(above)) && realOrNull(dir);
  const plain = real ?? path.resolve(dir);
  return plain.length <= (real ? MAX_PATH : MAX_GONE) ? plain : null;
};

/** Whether `file` is the ledger of a checkout on trial: not there yet, or in no folder the person works in. */
const trialLedger = (file: string): boolean => {
  const real = canonical(file);
  const git = /^.*[\\/]\.git(?=[\\/]workit(?:[\\/]|$)|$)/s.exec(real)?.[0];
  const under = (dir: string) => {
    const below = path.relative(canonical(dir), real);
    // From another drive it is a whole path.
    return !below.startsWith("..") && !path.isAbsolute(below);
  };
  return !!git && !(existsSync(git) && under(homeExpanded("~")) && !under(resolveStateDir()));
};

/**
 * The literal files `command` writes, each in every directory of `dirs` and in
 * every one a `cd` or `pushd` before it names, whether or not that move runs:
 * a registry is guarded wherever the command may stand. `wide` gathers the
 * writes that name more than one file, read only where the command stands (`here`).
 * `names` are the words with a known value of the command around it.
 */
export const literalWrites = (
  command: string,
  dialect: ShellDialect,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
  depth = 0,
  wide: WideWrite[] = [],
  outer: ValueOf = valueIn(reachDirs()),
  names: readonly string[] = [],
): string[] => {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  // On Windows a backslash parts a path or, as in `c\d`, quotes a letter: both count.
  const readings = [...new Set([gitBashPaths(command, dialect, platform), command])];
  const value = valuesOf(command, dialect, outer);
  // One file by `~` is in the hook's home whatever the command does to HOME, as before; a
  // pattern or a folder taken whole (`whole`) is read only where the command leaves HOME alone.
  const spelled = (file: string, whole = false) => {
    // A script whose HOME the command around it sets has another one.
    const set = whole || outer("HOME") === null;
    const home = set ? value("HOME") : process.env.HOME || os.homedir();
    const text = expandPath(file, value);
    return home ? fromTilde(text, home) : text;
  };
  // Agents name the folder of a repository they try something in: its ledger is free to them.
  let named = new Set<string>();
  // A wrapped command is read again, with the other slash on Windows.
  const slashed = (file: string) => (win ? file.replaceAll("\\", "/") : file);
  const kept = (files: string[], word: string) => {
    const by = slashed(word);
    const free = named.has(by) || named.has(path.dirname(by));
    return free ? files.filter((file) => !trialLedger(file)) : files;
  };
  const under = (file: string, from: string[], collapse = false, whole = false): string[] => {
    const text = spelled(file, whole);
    if (/[$`]/.test(text)) return [];
    if (p.isAbsolute(text)) return kept([win ? driveForm(text) : text], file);
    const at = (dir: string) => (collapse ? p.resolve(dir, text) : resolvedUnder(dir, text, p));
    return kept(from.map(at), file);
  };
  const literal = (file: string, collapse = false) => under(file, dirs, collapse);
  return readings.flatMap((reading) => {
    let here: string | null = dirs[0] ?? null;
    const groups: Array<string | null> = [];
    const segments = withKnown(segmentsOf(reading, dialect), reading, value);
    return withPiped(segments).flatMap((segment) => {
      const own = [...names, ...(segment.named ?? [])];
      named = new Set(own.map(slashed));
      if (segment.group === "open") groups.push(here);
      else if (segment.group === "close") here = groups.pop() ?? null;
      const words = commandWords(segment.words);
      const [verb = "", ...args] = pastLead(words);
      const name = nameOf(verb);
      if (CD.has(name) || PUSHD.has(name)) {
        const to = args.find((arg) => !arg.startsWith("-")) ?? "~";
        here = args.includes("-")
          ? null
          : (under(to, here === null ? [] : [here], false, true)[0] ?? null);
        dirs.push(
          ...literal(to, !args.includes("-P"))
            .flatMap((dir) => shortDir(dir) ?? [])
            .filter((dir) => !dirs.includes(dir)),
        );
        dirs.splice(0, dirs.length - MAX_DIRS);
      } else if (POPD.has(name)) here = null;
      const inner = deeper(wrappedScript(words) ?? shellScript(pastLead(words)), depth);
      // The script starts where the command stands.
      const from = here === null ? dirs : [here, ...dirs.filter((dir) => dir !== here)];
      const runs = (dir: string) => workitRunDir(dir, words, (to) => literal(to));
      const files = writtenIn(segment, words).known;
      const taken = new Set(takenBy(words));
      const found = new Set(segment.find ? foundBy(segment.find.args) : []);
      for (const folder of new Set([...found].map((file) => path.dirname(file))))
        for (const at of under(folder, here === null ? [] : [here], false, true))
          wide.push({ file: at, takes: false, find: segment.find });
      for (const file of files) {
        const takes = taken.has(file);
        const text = spelled(file, true);
        const unknown = /\$\{?(?:env:)?(\w+)[^$]*$/i.exec(text)?.[1];
        if (unknown) {
          if (value(unknown) === undefined) wide.push({ file: text, takes });
        } else if (!found.has(file) && (takes || /[*?[]/.test(text)))
          for (const at of under(file, here === null ? [] : [here], false, true))
            wide.push({ file: at, takes });
      }
      const nested =
        inner === null
          ? []
          : literalWrites(
              inner,
              "posix",
              from.flatMap(runs),
              platform,
              depth + 1,
              wide,
              value,
              own,
            );
      return [...nested, ...files.flatMap((file) => literal(file))];
    });
  });
};

// --- the live-session note (#274) ------------------------------------------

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
  const home = process.env.HOME || os.homedir();
  return /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/.test(file)
    ? fromTilde(file.replace(/^\$(?:HOME|\{HOME\})/, "~"), home)
    : file;
};

/**
 * Per top-level segment, the files it writes (redirects, `touch`, `rm`,
 * `sed -i`…) and `workit git commit|branch|stage|unstage`, resolved against the
 * directory that segment runs in (`cd`, `pushd`/`popd`, `( … )` groups). A
 * relative target in an unknown directory is skipped. One `sh -c '…'` script is
 * read too. `confined` (a subagent's confinement) also reads the output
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
  const read = segmentsOf(command, dialect);
  // A subagent's fence keeps its own reading of names.
  const segments = withPiped(confined ? read : withKnown(read, command, valueIn(reachDirs())));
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
      wrappedScript(words) ?? (depth === 0 ? shellScript(pastLead(words)) : null),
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

const liveText = ({ marker, checkout, ageMs }: LiveConflict): string =>
  `workit: ${checkout} is also in use by another live agent session, ${HOST_LABELS[marker.host] ?? marker.host} session ${marker.session}${marker.pid === null ? "" : ` (pid ${marker.pid})`}, last active ${ageText(ageMs)} ago. Your changes there mix with its own: unless the user wants both in one checkout, work in your own worktree (\`git worktree add <path> -b <branch>\`, or \`workit fanout worktree create <slice>\`).`;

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
 * What a session that writes `targets` hears, once per checkout, when another
 * live session works there and the workspace keeps `liveSessionGuard` on. The
 * write runs (#1514): whose checkout it is, only the two sessions can tell.
 */
export const liveNote = (
  owner: LiveOwner,
  targets: readonly string[],
  deps?: LiveDeps,
): string | null => {
  try {
    const notes = guarded(targets).flatMap((target) => {
      const conflict = liveConflict(target, owner, deps);
      return conflict && workspaceLiveSessionGuard(conflict.checkout) && tellOnce(conflict, owner)
        ? liveText(conflict)
        : [];
    });
    return notes.join("\n") || null;
  } catch {
    return null;
  }
};

/** The note for a session's writes, whose checkouts it then marks as its own where they are free. */
const noteAndClaim = (
  owner: LiveOwner,
  targets: readonly string[],
  deps?: LiveDeps,
): HookDecision => {
  // Antigravity shows the model nothing beside a tool call: its next turn has the note (handle.ts).
  const text = owner.host.startsWith("antigravity") ? null : liveNote(owner, targets, deps);
  for (const target of guarded(targets)) claimLiveSession(target, owner, deps);
  return text ? { kind: "context", text } : NONE;
};

/**
 * `file` resolved against `dir`, except that a path with a `..` part is only
 * joined: after a symlink, `..` climbs from the link's target, so the judge
 * walks it on the real filesystem instead of collapsing it here.
 */
const resolvedUnder = (dir: string, file: string, p: path.PlatformPath = path): string =>
  !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)
    ? p.resolve(dir, file)
    : p.isAbsolute(file)
      ? file
      : `${dir}${p.sep}${file}`;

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

/**
 * Whether `file` is `<git common dir>/workit` itself, its `ledger`,
 * or its `store.db*`: under a dir named `.git`, or one holding HEAD
 * and objects (a bare repository, `--separate-git-dir`).
 */
export const inRepoLedger = (file: string): boolean =>
  [
    ...file.matchAll(
      /[\\/]workit(?:$|[\\/](?:ledger|store\.db(?:-wal|-shm|-journal)?)(?=[\\/]|$))/g,
    ),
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
  for (const target of new Set(targets)) {
    const file = homeExpanded(target);
    const registry =
      underRegistry(state, cwd, file, process.platform, canonical) ??
      (inRepoLedger(canonical(resolvedUnder(cwd, file))) ? "ledger" : null) ??
      (configs.some((dir) => underConfig(dir, cwd, file, process.platform, canonical))
        ? "grants"
        : null);
    if (registry) return { file: target, registry };
  }
  return null;
};

/** A file of each of STATE_STORES, below the state dir: itself or, for a folder, one in it. */
const STORE_FILES = STATE_STORES.flatMap((store) => {
  const name = store.replace(/(?<=\w)\*/, "").replaceAll("#", "1");
  return name.includes(".") || name === INSTALL_MARK
    ? [name]
    : [`${name}/store.json`, `${name}/store.jsonl`];
});
const REPO_FILES = STORE_FILES.filter((file) => file.startsWith("folders/")).map((file) =>
  file.replace("folders/*", "workit"),
);

/** What a command reached: a guarded registry, and for a `find` how to leave it out. */
type Reached = { file: string; registry: Registry; instead?: string };

/** Each folder a `find` may not reach into, with the guarded files in it. */
const below = (dir: string, files: readonly string[]) => ({
  dir,
  files: files.map((file) => path.join(dir, file)),
});
const guardedFolders = () => [
  below(canonical(resolveStateDir()), STORE_FILES),
  ...configDirs().map((dir) => below(canonical(dir), CONFIG_FILES)),
];

/** What `find` takes of a registry from `folder`, or null; `dirs` are guardedFolders. */
const foundRegistry = (
  folder: string,
  find: Find,
  dirs: ReturnType<typeof guardedFolders>,
): Reached | null => {
  const from = canonical(folder);
  const inGit = /^.*?[\\/]\.git(?=[\\/]|$)/.exec(from)?.[0];
  const git = inGit ?? path.join(from, ".git");
  // Emptying a whole checkout is free, as `rm -rf` on it is: from above, only names count.
  const named = find.names.length > 0 && existsSync(path.join(git, "workit"));
  const guards = [...dirs, ...(inGit || named ? [below(git, REPO_FILES)] : [])];
  for (const { dir, files } of guards) {
    const taken = files.find((file) => findTakes(find, from, file));
    const registry = taken && registryTarget(from, [taken])?.registry;
    if (!registry) continue;
    // `find` prints each path from its folder on, so this holds however the folder is written.
    const rel = path.relative(from, dir).replaceAll("\\", "/");
    const out =
      rel && !/^\.\.|^\/|:/.test(rel)
        ? `add \`-not -path '*/${rel}${find.whole ? "" : "/"}*'\` to the find, or `
        : "";
    return {
      file: folder,
      registry,
      instead: `To delete other files, ${out}start it in a narrower folder.`,
    };
  }
  return null;
};

/** The first of `wide` that can reach a guarded registry, with it. */
const wideTarget = (wide: readonly WideWrite[]): Reached | null => {
  if (wide.length === 0) return null;
  const { covers } = reachTests({
    ...reachDirs(),
    state: resolveStateDir(),
    configs: configDirs(),
  });
  const dirs = guardedFolders();
  for (const { file, takes, find } of wide) {
    const found = find ? foundRegistry(file, find, dirs) : null;
    if (found) return found;
    if (find) continue;
    const store = file.includes("$") ? unknownReach(file) : covers(file, takes);
    if (store === null) continue;
    const registry = store.startsWith("issued")
      ? "issued"
      : store === "config"
        ? "grants"
        : store === "approvals"
          ? store
          : "ledger";
    return { file, registry };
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
  const relative = p.relative(
    fold(real(p.resolve(dir))),
    fold(real(resolvedUnder(cwd, win ? driveForm(target) : target, p))),
  );
  return relative.startsWith("..") || p.isAbsolute(relative) ? null : relative.split(p.sep);
};

/** Which state registry `target` is or is inside: `<state>/issued*` or `<state>/approvals`. */
export const underRegistry = (
  state: string,
  cwd: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  real: (file: string) => string = (file) => file,
): Registry | null => {
  const parts = partsUnder(state, cwd, target, platform, real);
  if (!parts || !inStateStore(parts)) return null;
  if (parts[0].startsWith("issued")) return "issued";
  // The verdict store, the agent stamps, a non-git folder's ledger (<state>/folders/<slug>/ledger),
  // or Workit's stores and spools (docs/specs/events-db.md, threads.md, index-db.md).
  return parts[0] === "approvals" ? "approvals" : "ledger";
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
      "Approval requests and the user's yes are written only by Workit: run `workit approve <id>` as its own call, so the host or a window asks the user (where neither can, they run it in their own terminal); never edit the approvals registry by hand.",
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
      "Only the user changes it: if they want that, run `workit grant set <ws> <kind>=<value>` or `workit workspace set <ws> <key>=<value>` and a window asks them (where none opens, they run it in their own terminal). `workit grant show` and `workit workspace list` read it.",
  },
};

const registryDeny = ({ file, registry, instead }: Reached, how = "is under"): HookDecision => {
  const { label, what, unblock: only } = REGISTRY_DENY[registry];
  const unblock = instead ? `${only} ${instead}` : only;
  return {
    kind: "deny",
    reason: `workit ${label}: ${file} ${how} ${what}. ${unblock}`,
    unblock,
  };
};

/**
 * Guard a working-tree edit against protected Workit registries. With `owner`
 * (the hook's session), an edit in another live session's checkout runs with a
 * note, and any other refreshes the owner's marker in each checkout it touches.
 */
export function writeGate(
  cwd: string,
  paths: readonly string[] | null,
  owner?: LiveOwner | null,
  deps?: LiveDeps,
): HookDecision {
  const forged = paths?.length ? registryTarget(cwd, paths) : null;
  if (forged) return registryDeny(forged);
  if (!owner) return NONE;
  return noteAndClaim(owner, liveTargets(cwd, paths), deps);
}

/**
 * The write gates on one shell command: the registry guard on the literal
 * paths it writes, and the live-session note and marker (writeGate) for its
 * writes and mutating git commands in the directories they run in. A script nested past MAX_SCRIPT_DEPTH is unanalyzable: denied.
 */
export function shellGate(
  cwd: string,
  command: string,
  owner: LiveOwner | null,
  dialect: ShellDialect = "posix",
  deps?: LiveDeps,
): HookDecision {
  try {
    return withLookups(() => shellGates(cwd, command, owner, dialect, deps));
  } catch (error) {
    if (error instanceof ScriptDepthError) return unreadable(error, command, null);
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
  const wide: WideWrite[] = [];
  const written = literalWrites(command, dialect, [cwd], process.platform, 0, wide);
  const forged = registryTarget(cwd, written);
  if (forged) return registryDeny(forged);
  const reached = wideTarget(wide);
  if (reached) return registryDeny(reached, "reaches");
  const files = written.map((file) => canonical(resolvedUnder(cwd, homeExpanded(file))));
  const steered = settingsEnvGate(files, command);
  if (steered.kind === "deny") return steered;
  return owner ? noteAndClaim(owner, shellMutationTargets(cwd, command, dialect), deps) : NONE;
}
