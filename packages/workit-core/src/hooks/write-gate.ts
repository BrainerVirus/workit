// The before-write gate (S17). With no writer lease, a branch task's unmet
// before-write requirements (an open product choice, a missing plan) deny
// working-tree edits where the host has a pre-write hook, naming the exact
// unblock. History moves (commit, merge, rebase, stash pop) are not edits.
// Reads only the task index, one task snapshot and the ledger; never
// migrates, never captures a candidate, and fails open on any state error.
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileSignature, TaskReader } from "../core/task-read";
import { latestJudgment, writeBlockers, type WriteBlocker } from "../core/policy/derive";
import { applicableDecision } from "../core/task-evaluation";
import {
  claimLiveSession,
  liveConflict,
  type LiveConflict,
  type LiveDeps,
  type LiveOwner,
} from "../core/live-session";
import { grantsDir } from "../autonomy";
import { resolveConfigDir } from "../core/config";
import { SEAL_FILE } from "../core/grant-seal";
import { resolveStateDir } from "../core/logger";
import { workspaceLiveSessionGuard } from "../core/workspaces";
import { appendHookObserved, ledgerPath } from "../ledger";
import type { HookDecision } from "./protocol";
import {
  cmdScript,
  inWorkitWorkspace,
  parallelCommands,
  powershellOpaque,
  powershellScript,
  rawInvocations,
  xargsCommands,
  workitCheckTail,
  skipWorkitGlobals,
  workitInvocations,
  type RawInvocation,
  analysisDenial,
} from "./raw-git";
import { expandGlob, globPattern } from "./path-glob";
import { effectsOf, type Effects } from "./shell-effects";
import { MAX_SCRIPT_DEPTH, ScriptDepthError } from "./shell-wrappers";
import { segmentsOf, type Segment, type ShellDialect } from "./shell-words";
import { CMD_VAR } from "./windows-reads";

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
 * write through it creates that target (#837). Null past 40 links.
 */
const realPath = (file: string, dangling = true): string | null => {
  let dir = path.resolve(file);
  let rest = "";
  for (let hops = 0; ;) {
    try {
      // Native resolution also expands Windows 8.3 short names (RUNNER~1).
      return path.join(realpathSync.native(dir), rest);
    } catch {
      const link = dangling ? linkTarget(dir) : null;
      if (link !== null) {
        if (++hops > 40) return null;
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

const canonical = (file: string, dangling = true): string =>
  realPath(file, dangling) ?? path.resolve(file);

/**
 * Writes the gate never blocks: files outside the checkout (e.g. /tmp),
 * Markdown (*.md, *.mdx), the top-level `docs/` tree, any `plans/` directory,
 * and the plan files the task's judgment cites.
 */
const exempt = (cwd: string, root: string, file: string, plans: ReadonlySet<string>): boolean => {
  const fold = (value: string) => (CASE_INSENSITIVE ? value.toLowerCase() : value);
  // As before #837: a dangling symlink names the file in the checkout, not where it points.
  const relative = path.relative(
    fold(canonical(root, false)),
    fold(canonical(path.resolve(cwd, file), false)),
  );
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
export const pastOptions = (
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

/** A `find` that deletes: its roots as written and its name, path and regex tests (#984). */
type FindRemoval = { roots: string[]; tests: Array<[kind: string, pattern: string]> };

/**
 * The paths one simple command removes or moves away (#984): `rm`, `rmdir`, `unlink`, `mv`'s
 * sources, `rsync --delete`'s destination and PowerShell's Remove-Item and Move-Item (and
 * aliases); a `find` that deletes (`-delete`, or `-exec`/`-execdir` running a removal) as `find`.
 */
const removalsOf = (
  input: string[],
): { files: string[]; find?: FindRemoval; verb: Removal["verb"] } => {
  const [command = "", ...args] = pastLead(input);
  const name = (command.split(/[\\/]/).at(-1) ?? "").toLowerCase();
  const files = operands(args);
  const verb = "removes";
  if (/^(?:rm|rmdir|rd|unlink|shred|remove-item|ri|del|erase)$/.test(name)) return { files, verb };
  if (/^(?:mv|move-item|mi|move)$/.test(name)) {
    const into = valueOf(args, /^(?:-[a-zA-Z]*t|--target-directory=?)(.*)$/s);
    return {
      files: into === undefined ? files.slice(0, -1) : files.filter((file) => file !== into),
      verb: "moves",
    };
  }
  if (name === "rsync" && args.some((arg) => /^--del(?:ete|$)/.test(arg)))
    return { files: files.slice(-1), verb };
  const removes = args.some(
    (arg, at) =>
      arg === "-delete" ||
      (/^-(?:exec|execdir|ok|okdir)$/.test(arg) &&
        /^(?:rm|rmdir|unlink|shred|mv|truncate|cp|dd|tee|sh|bash|dash|zsh)$/.test(
          commandName(args[at + 1] ?? ""),
        )),
  );
  if (name !== "find" || !removes) return { files: [], verb };
  const end = args.findIndex((arg) => /^[-(!]/.test(arg));
  const roots = end === 0 ? ["."] : args.slice(0, end);
  const tests: Array<[string, string]> = [];
  for (const [at, arg] of args.entries()) {
    const kind = /^-(i?)(?:name|path|wholename|regex)$/.exec(arg);
    const value = args[at + 1];
    if (kind && value !== undefined)
      tests.push([`${arg.replace(/^-i?/, "").replace("wholename", "path")}${kind[1]}`, value]);
  }
  // A negated test is not read: the find is judged as if it had none.
  const negated = args.some((arg) => arg === "!" || arg === "-not");
  return { files: roots, find: { roots, tests: negated ? [] : tests }, verb };
};

/**
 * Wrappers that run their operand as the command, with the option letters that take a value
 * (`#`: one operand comes before the command).
 */
export const WRAPPERS: Record<string, string> = {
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

const INTERPRETERS = /^(?:python[\d.]*|node|bun|deno|ruby|perl|php|tsx|ts-node)$/;
/** An interpreter option that runs inline code: `-c`, `-e`, `-p`, `--eval[=<code>]`, `--print[=<code>]`. */
const INLINE_CODE = /^-[a-zA-Z]*[cep]$|^--(?:eval|print)(?:=|$)/;

/** Whether `file` is a config dir itself. */
const isConfigDir = (file: string): boolean =>
  configDirs().some((dir) => canonical(dir) === canonical(file));

/** Whether `file` is a config dir or a state registry root (`<state>/issued*`, `<state>/approvals`). */
const isRoot = (file: string): boolean =>
  isConfigDir(file) ||
  /^(?:issued[^\\/]*|approvals|verdicts|agent-stamps|(?:workit|threads|index)\.db(?:-wal|-shm)?|hook-denials\.spool[^\\/]*)$/.test(
    path.relative(canonical(resolveStateDir()), canonical(file)),
  );

/** Calls that only read or print what they are given. */
const READ_CALLS =
  /^(?:print|log|info|warn|error|debug|puts|readdir(?:Sync)?|listdir|scandir|iterdir|glob|l?stat(?:Sync)?|exists(?:Sync)?|isdir|isfile|is_dir|is_file|access(?:Sync)?|realpath(?:Sync)?|dirname|basename|relative|str|repr|len)$/;
/** Calls that change files (Python, Node, Ruby, PHP names), for a path value that may reach one. */
const MUTATING_CALLS =
  /^(?:renames?(?:Sync)?|move(?:_into)?|copy(?:2|file|tree|File|_into)?(?:Sync)?|cp(?:Sync)?|rm(?:tree|dir|Sync|dirSync)?|unlink(?:Sync)?|remove(?:dirs)?|mkdirs?(?:Sync)?|makedirs|mkdtemp(?:Sync)?|(?:sym|hard)?link(?:Sync|_to)?|write\w*|append\w*|f?truncate(?:Sync)?|ch(?:mod|own)(?:Sync)?|touch|open(?:Sync)?|dump|save|extractall|unpack_archive|put_contents|mv|FileUtils)$/;
/**
 * Inline code that runs code by name, reaches a call by a computed name, deletes (a file's
 * `.delete()`), changes a file's mode or times through a member of a module Workit reads, or
 * sets a loader: a word anywhere in it, string literals included. The modules and globals that
 * run commands are refused by `unread`.
 */
const SPAWNS =
  /getattr|Reflect|getOwnPropertyDescriptor|FileIO|\.copy\s*\((?!\s*\))|utime|ch(?:mod|own)|\.delete\s*\(\s*\)|(?:PYTHON|NODE_)\w*\+?=|-r\b|--(?:require|import|env-file|[\w-]*loader)|\b(?:exec\w*|eval|(?:unlink|rename|remove)\w*)\b|\]\s*\(/;
/**
 * Inline code's tokens, left to right: a whole-line comment (`#`, `//`, or a
 * block comment that starts a line), a read (`open(<literal path or name>[,
 * <read mode>][, encoding=…])`, printing to stdout or stderr), a
 * triple-quoted string, a template literal, an f-string, a string literal, or
 * a regex literal where one may start: not after a name, a number, `.`, `]`
 * or a quote (`len(a) / 2` divides) unless the name is `return`, `typeof`… A
 * block comment that starts mid-line is not read as one, so a quote in it is
 * left over.
 */
const TOKENS =
  /^[ \t]*(#.*|\/\/.*|\/\*[\s\S]*?\*\/)|\bopen\w*\s*\(\s*(?:(['"])(?![rbtUwax+]*\2)[^'"\\\n]*\2|[\w.]+)?\s*(?:,\s*(?:(['"])[rbt]*\3|encoding\s*=\s*(['"])[\w-]+\4)\s*)*\)|std(?:out|err)\.write|([rRbBuUfF]{0,2})('''|""")(?:\\[\s\S]|(?!\6)[\s\S])*?\6|`((?:\\[\s\S]|\$\{[^{}`]*\}|[^\\`$]|\$(?!\{))*)`|[rR]?[fF][rR]?(['"])((?:\\.|\{[^{}\n]*\}|(?!\8)[^\\\n{}])*)\8|(?<![fF][rR]?)(['"])(?:\\.|(?!\10)[^\\\n])*\10|(?<=(?:^|[^\w$.\]'"`\s]|\b(?:return|typeof|void|delete|case|in|yield|await|else|do))\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//gm;

/**
 * Inline code as `writesIn` reads it: reads and string literals dropped, a
 * template literal or an f-string replaced by the code in its braces, a
 * comment's quotes dropped (a `#` line is a comment only in Python: in Node
 * it may be a private field), and a triple-quoted f-string and a regex
 * literal kept, so their quotes are left over.
 */
const strip = (text: string, python: boolean, modules: string[] = []): string =>
  text.replace(
    TOKENS,
    (
      token: string,
      comment: string | undefined,
      _path: string | undefined,
      _mode: string | undefined,
      _encoding: string | undefined,
      prefix: string | undefined,
      triple: string | undefined,
      template: string | undefined,
      _quote: string | undefined,
      fstring: string | undefined,
      string: string | undefined,
      at: number,
    ) => {
      const code = template ?? fstring;
      if (comment) return python || comment[0] !== "#" ? token.replace(/['"`]/g, "") : token;
      if (code !== undefined)
        return `\n${strip(code.match(/\{[^{}]*\}/g)?.join("\n") ?? "", python, modules)}\n`;
      // A module a `require(`, `import(`, `import` or `from` names stands as `«<index in modules>»`.
      if (
        string &&
        /^[\w@.:/-]+$/.test(token.slice(1, -1)) &&
        /(?:\b(?:require|import)\s*\(\s*|\b(?:from|import)\s*)$/.test(
          text.slice(Math.max(0, at - 24), at),
        )
      )
        return `«${modules.push(token.slice(1, -1)) - 1}»`;
      // A string stands as `0`, so a call still shows how many arguments it takes.
      if (string || (triple && !/f/i.test(prefix ?? ""))) return "0";
      // A read is dropped; `stdout.write` stays `stdout`, a member of `sys` and `process`.
      return token[0] === "o" ? "" : token[0] === "s" ? token.slice(0, 6) : token;
    },
  );

/** Modules inline code may import whole: Python's, then Node's (bare or `node:`, and any `*.json`). */
const PY_WHOLE = new Set(
  "json re math collections itertools functools datetime time hashlib base64 glob fnmatch csv io string textwrap statistics difflib shlex pprint typing ast tomllib configparser pathlib urllib.parse xml.etree.ElementTree os.path".split(
    " ",
  ),
);
const NODE_WHOLE = new Set(
  "path os url util crypto assert zlib querystring readline buffer".split(" "),
);
const FS_READS =
  "readFileSync readFile readdirSync readdir statSync lstatSync stat lstat existsSync accessSync realpathSync readlinkSync createReadStream promises constants";
/** Modules (and Node globals) inline code may use only through these members. */
const MEMBERS: Record<string, string> = {
  "py os": "path getcwd listdir scandir walk stat environ getenv sep linesep",
  "py sys": "argv stdin stdout stderr exit version version_info platform path maxsize",
  // `yaml.unsafe_load` and the full loaders build objects from tags: code.
  "py yaml": "safe_load safe_load_all safe_dump safe_dump_all YAMLError",
  fs: FS_READS,
  "fs/promises": FS_READS,
  process: "argv env cwd exit exitCode stdout stderr stdin platform version versions hrtime",
  Bun: "file argv env version inspect",
};
/**
 * Names inline code may not use: a dunder, a private member (`._x`, Python and Node), a reflective builtin or global, code
 * evaluated from an annotation, a module reached through another; in Node, a computed object key
 * or (strings included) a `flag` option, which opens a file to write.
 */
const AMBIENT = {
  py: /__\w+__|\.\s*_|(?<![\w.])(?:compile|globals|locals|vars|setattr|delattr|breakpoint|help)(?!\w)|get_type_hints|ForwardRef|\.\s*(?:os|sys|subprocess|shutil|builtins|importlib|ctypes|posix|codecs)(?!\w)/,
  js: /__\w+__|\.\s*_|(?<![\w$.])(?:globalThis|global|module|Function|WebAssembly|Worker|Deno)(?![\w$])|[{,]\s*\[[^\]]*\]\s*:/,
  raw: /constructor|[gs]etPrototypeOf|getOwnPropertyNames|\bflags?\b/,
};
const OUTSIDE =
  " is outside the modules Workit reads in inline code (json, re, pathlib, os.path, fs reads…)";

/**
 * Why inline code (`bare`, as `strip` left it, with the `modules` it names) reaches past the
 * modules Workit reads: an import that is not literal or not in PY_WHOLE, NODE_WHOLE or MEMBERS,
 * a name it imports that is not an allowed member, a module it binds (or a Node global) used
 * other than as `name.member` (a member in MEMBERS where the module has a list), or an AMBIENT
 * name (in Node, `raw` is matched against the whole `text`, strings included). Null when none.
 */
const unread = (
  bare: string,
  modules: readonly string[],
  python: boolean,
  text: string,
): string | null => {
  let why: string | null = null;
  const refuse = (what: string) => {
    why ??= `\`${what.trim().replace(/«(\d+)»/g, (_, at) => `'${modules[at]}'`)}\`${OUTSIDE}`;
    return " ";
  };
  // Each name a module is bound to, with the members it may be used with ("" any).
  const bound = new Map<string, string>();
  /** The members `module` may be used with: "" any, undefined not allowed. */
  const members = (module: string): string | undefined =>
    python
      ? PY_WHOLE.has(module)
        ? ""
        : MEMBERS[`py ${module}`]
      : NODE_WHOLE.has(module) || module.endsWith(".json")
        ? ""
        : MEMBERS[module];
  const allows = (list: string, member: string) => !list || list.split(" ").includes(member);
  // A whole-line comment (`strip` keeps its words) imports nothing.
  let rest = bare.replace(python ? /^[ \t]*#.*/gm : /^[ \t]*(?:\/\/.*|\/\*[\s\S]*?\*\/)/gm, " ");
  if (python) {
    rest = rest
      .replace(
        /(?<![\w.])from\s+([\w.]+)\s+import\s+(\*|\([\w\s,]*\)|\w+(?:\s+as\s+\w+)?(?:\s*,\s*\w+(?:\s+as\s+\w+)?)*)/g,
        (statement, module: string, list: string) => {
          for (const item of list.replace(/[()]/g, "").split(",")) {
            const [name, alias = name] = item.trim().split(/\s+as\s+/);
            const of = members(module);
            // `from os import path` binds a module; `from json import *` binds names Workit cannot see.
            if (members(`${module}.${name}`) !== undefined)
              bound.set(alias, members(`${module}.${name}`)!);
            else if (name === "*" || of === undefined || (name && !allows(of, name)))
              return refuse(statement);
          }
          return " ";
        },
      )
      .replace(
        /(?<![\w.])import\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)/g,
        (statement, list: string) => {
          for (const item of list.split(",")) {
            const [module, alias] = item.trim().split(/\s+as\s+/);
            const of = members(module);
            if (of === undefined) return refuse(statement);
            // `import urllib.parse` binds `urllib`, used only as `urllib.parse`.
            const [top, next] = module.split(".");
            if (alias) bound.set(alias, of);
            else bound.set(top, members(top) ?? next);
          }
          return " ";
        },
      );
  } else {
    /** A module's import: each name bound to it, the members destructured, the member used. */
    const use = (
      statement: string,
      at: string,
      names: Array<string | undefined>,
      list?: string,
      member?: string,
    ): string => {
      const module = modules[Number(at)].replace(/^node:/, "");
      const of = members(module);
      if (of === undefined) return refuse(statement);
      if (member !== undefined) return allows(of, member) ? " " : refuse(statement);
      for (const name of names) if (name && !module.endsWith(".json")) bound.set(name, of);
      for (const item of list?.split(",") ?? []) {
        const key = item.trim().split(/\s*(?::|\bas\b|=)\s*/)[0];
        if (key && (!/^[\w$]+$/.test(key) || !allows(of, key))) return refuse(statement);
      }
      // `require('fs')` passed whole (`Object.values(require('fs'))`) reaches every member.
      return of && !names.some(Boolean) && list === undefined ? refuse(statement) : " ";
    };
    rest = rest
      .replace(
        /(?<![\w$.])import\s*(?:([\w$]+)\s*,?\s*)?(?:\*\s*as\s+([\w$]+)\s*|\{([^{}]*)\}\s*)?(?:from\s*)?«(\d+)»/g,
        (statement, name?: string, all?: string, list?: string, at = "") =>
          use(statement, at, [name, all], list),
      )
      .replace(
        /(?:(?<![\w$.])(?:(?:const|let|var)\s+)?(?:([\w$]+)|\{([^{}]*)\})\s*=\s*(?:await\s+)?)?(?<![\w$.])(?:require|import)\s*\(\s*«(\d+)»\s*\)(?:\s*\.\s*([\w$]+))?/g,
        (statement, name?: string, list?: string, at = "", member?: string) =>
          use(statement, at, [name], list, member),
      );
  }
  // An import or require left over is one Workit cannot read (`require(x)`, `__import__`, `import(\`…\`)`).
  const left = /(?<![\w$.])(?:require|import|__import__)(?![\w$])[^;\n]{0,24}/.exec(rest);
  if (left) refuse(left[0]);
  const ambient = python
    ? AMBIENT.py.exec(rest)
    : (AMBIENT.js.exec(rest) ?? AMBIENT.raw.exec(text));
  if (ambient) refuse(ambient[0]);
  // Node's `-e` code has every builtin module as a global (`child_process.execSync(…)`), and
  // `process` and `Bun`: each is used only through its members ("-": none).
  if (!python)
    for (const name of [...builtinModules, "Bun"])
      if (
        /^[A-Za-z_]\w*$/.test(name) &&
        name !== "console" &&
        !bound.has(name) &&
        !NODE_WHOLE.has(name)
      )
        bound.set(name, MEMBERS[name] ?? "-");
  for (const [name, of] of bound)
    for (const use of rest.matchAll(
      new RegExp(
        `(?<![\\w$.])${name.replaceAll("$", "\\$")}(?![\\w$])(?:\\s*\\.\\s*([\\w$]+))?`,
        "g",
      ),
    ))
      if (use[1] === undefined || !allows(of, use[1])) refuse(use[0]);
  return why;
};

/**
 * A `.replace(` that may rename a path: anything but a string's two or three
 * plain positional arguments (`old, new[, count]`; `count=` named), so
 * `Path(p).replace(q)`, `.replace(q,)`, `.replace(target=q)` and `.replace(*a, *b)` count.
 */
const renames = (code: string): boolean =>
  [...code.matchAll(/\.replace\s*\(/g)].some(({ index, 0: call }) => {
    const given = [""];
    for (let at = index + call.length, depth = 0; at < code.length; at++) {
      const char = code[at];
      if (!depth && char === ")") break;
      if (!depth && char === ",") given.push("");
      else {
        depth += "([{".includes(char) ? 1 : ")]}".includes(char) ? -1 : 0;
        given[given.length - 1] += char;
      }
    }
    const used = given.map((text) => text.trim());
    if (used.length > 1 && !used.at(-1)) used.pop();
    return !(
      used.length >= 2 &&
      used.length <= 3 &&
      used.every(
        (text, at) =>
          text &&
          !text.startsWith("*") &&
          (!/^\w+\s*=(?![=>])/.test(text) || (at === 2 && /^count\s*=/.test(text))),
      )
    );
  });

/**
 * A call on what an expression returns (`Object.values(fs).find(…)(…)`,
 * `(0, f)(…)`): a call reached by a computed name. A function literal called
 * at once (`(() => …)()`, `(async function () { … })()`, `(lambda: …)()`) is not.
 */
const callsResult = (code: string): boolean =>
  [...code.matchAll(/\)\s*\(/g)].some(({ index }) => {
    let at = index;
    for (let depth = 0; at >= 0; at--) {
      depth += code[at] === ")" ? 1 : code[at] === "(" ? -1 : 0;
      if (!depth) break;
    }
    // A call's own result (`f(…)(…)`), or a group other than a function literal.
    return (
      /[\w$\])]\s*$/.test(code.slice(0, Math.max(at, 0))) ||
      !/^\(\s*(?:async\b|function\b|lambda\b|\(?[\w$,\s]*\)?\s*=>)/.test(code.slice(at))
    );
  });

/**
 * Why inline Python or Node code (`code`; else an option, argument or assignment it is given)
 * may change files, or null: SPAWNS, strings or calls Workit cannot read, code that reaches past
 * the modules it reads (`unread`), a `.replace(` that may rename a path (`renames`), or a word
 * left by `strip` that names a call in MUTATING_CALLS (bar a list's `append` and `copy`).
 */
const writesIn = (text: string, python = false, code = true): string | null => {
  const modules: string[] = [];
  const bare = strip(text, python, modules);
  const spawns = SPAWNS.exec(text)?.[0];
  const word = [...bare.matchAll(/[\w$]+/g)].find(
    ([name]) => !/^(?:append|copy)$/.test(name) && MUTATING_CALLS.test(name),
  )?.[0];
  // Fail closed where the strings cannot be told apart: a quote or backtick left over (an
  // f-string or template literal with nested braces, a regex literal holding one) or a `\u`
  // or `\x` escape.
  return spawns !== undefined
    ? `\`${spawns}\` may run code or change files`
    : /['"`]/.test(bare) || /\\[ux]/.test(text) || callsResult(bare)
      ? "Workit cannot read its strings or a call on a returned value"
      : ((code ? unread(bare, modules, python, text) : null) ??
        (renames(bare)
          ? "`.replace(` may rename a path"
          : word === undefined
            ? null
            : `\`${word}\` may change files`));
};

/** Calls that only build a path: the value they return may reach any later call. */
const PATH_CALLS =
  /^(?:join|resolve|normalize|abspath|expanduser|expandvars|Path|PurePath|fspath)$/;

/**
 * How code uses a guarded dir (a config dir, a registry root) at `at`:
 * "reads" when the call around it is a known reader, or it only builds a path
 * (or is assigned) in code with no call that may change files; "builds" when
 * it builds a path (or is assigned) in code that may change files, so the
 * file written is not known; "takes" when any other call around it,
 * recognised or not, takes the dir itself.
 */
const rootUse = (text: string, at: number): "reads" | "builds" | "takes" => {
  let call: string | undefined;
  for (let index = at, depth = 0; index > 0 && call === undefined; index--) {
    const char = text[index - 1];
    if (char === ")") depth++;
    else if (char === "(" && depth-- === 0)
      call = /([\w$]+)\s*$/.exec(text.slice(0, index - 1))?.[1] ?? "";
    else if (depth <= 0 && /[;\n]/.test(char)) break;
  }
  if (call !== undefined && READ_CALLS.test(call)) return "reads";
  if (call !== undefined && !PATH_CALLS.test(call)) return "takes";
  return [...text.matchAll(/([\w$]+)\s*\(/g)].some(([, name]) => MUTATING_CALLS.test(name))
    ? "builds"
    : "reads";
};

/**
 * An editor command that cannot write: every `|`-separated part is `set`,
 * `syntax`, `colorscheme`, a bare search or a line number.
 */
const inertEdit = (command: string): boolean =>
  command
    .split("|")
    .every((part) =>
      /^:?(?:se(?:t)?|sy(?:ntax)?|colo(?:rscheme)?)(?:\s|$)|^[/?][^/?]*[/?]?$|^\d+$/.test(
        part.trim(),
      ),
    );

/** Options that take a value, by interpreter (the shape of WRAPPERS); a preload option's value runs too. */
const SCRIPT_OPTIONS: Array<[RegExp, RegExp]> = [
  [/^(?:(?:ba|z|k|da)?sh|source|\.)$/, /^(?:[-+][oO]|--(?:rcfile|init-file))$/],
  [/^python/, /^-[WXQ]$/],
  [
    /./,
    /^(?:-[rCI]|--(?:require|import|(?:experimental-)?loader|preload|input-type|conditions|title|cwd|tsconfig|project|env-file|config))$/,
  ],
];
const PRELOAD = /^(?:-r|--(?:require|import|(?:experimental-)?loader|preload|rcfile|init-file))$/;

/**
 * The script operand of a shell or interpreter, past options and their
 * values (none after `-m`, `-c`, `-e`, nor after `-`, or a shell's `-s`, which
 * read the script on stdin and pass the rest as arguments: #837), and the
 * modules its preload options run.
 */
const scriptArgs = (
  verb: string,
  args: readonly string[],
): { named?: string; preloads: string[] } => {
  const takes = SCRIPT_OPTIONS.find(([family]) => family.test(verb))?.[1] ?? /^$/;
  const shell = SCRIPT_OPTIONS[0][0].test(verb);
  const preloads: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const [option, value] = args[at].split(/=(.*)/s);
    if (value !== undefined && PRELOAD.test(option)) preloads.push(value);
    else if (/^-[mce]$|^--(?:eval|print)$|^-$/.test(option)) break;
    else if (shell && /^-[a-zA-Z]*s[a-zA-Z]*$/.test(option)) break;
    else if (takes.test(option)) {
      if (PRELOAD.test(option)) preloads.push(args[at + 1] ?? "");
      at++;
    } else if (!/^[-+]/.test(option) && option !== "run") return { named: args[at], preloads };
  }
  return { preloads };
};

/** The command a wrapper runs, past its options, values, assignments and a leading number; null with no wrapper. */
const unwrapped = (words: readonly string[]): string[] | null => {
  let at = 0;
  for (
    let takes: string | undefined;
    (takes = WRAPPERS[words[at]?.split(/[\\/]/).at(-1) ?? ""]) !== undefined;
  )
    at = pastOptions(words, at + 1, takes, true);
  return at ? words.slice(at) : null;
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

/** xargs options that take the next word as their value (`-J` and `-R` are BSD's). */
const XARGS_VALUE = /^-[InLPdsEaJR]$/;

/** The command `xargs` (or `find -exec`) runs with `{}` filled in by a path. */
const runsWriter = (words: readonly string[]): boolean => {
  // `{}` and the appended word may be a script: `eval`, which counts as one that writes.
  const filled = [
    ...words
      .filter((word) => word !== ";" && word !== "+")
      .map((word) => (word.includes("{}") ? "eval" : word)),
    "eval",
  ];
  // A command `{}` or stdin names (`find -exec {} f`, `xargs env`): any writer.
  if (pastLead(filled)[0] === "eval") return true;
  const edits = editsOf(filled);
  return edits === null || edits.length > 0 || opaqueWrites(filled) !== null;
};

/**
 * For an implementer's confinement: commands that may write where the edit
 * analysis cannot see (interpreters, chmod, rsync, `find -delete`, `xargs rm`,
 * `awk -i`, a `-c` shell script): the paths they may change, "." standing for
 * the directory they run in; null when the command is none of them.
 */
const opaqueWrites = (
  input: readonly string[],
  scriptOf: (index: number) => string | undefined = (index) => input[index],
  fed?: string | null,
  loads = false,
): string[] | null => {
  const words = pastLead(input);
  if (words[0] === "xargs") {
    let at = 1;
    let token = "{}";
    for (; words[at]?.startsWith("-"); at += XARGS_VALUE.test(words[at]) ? 2 : 1)
      token =
        words[at] === "-I"
          ? (words[at + 1] ?? token)
          : (/^-[Ii](.+)|^--replace=(.+)/s.exec(words[at])?.slice(1).join("") ?? token);
    // A command named by stdin (`echo touch | xargs -I{} {} f`, BSD's `xargs -J % % f`) may be any
    // writer; with no command, xargs echoes.
    const named = pastLead(words.slice(at))[0] ?? "";
    if (at >= words.length) return null;
    return named.includes(token) ||
      named.includes("{}") ||
      words.slice(1, at).some((word) => word.startsWith("-J")) ||
      runsWriter(words.slice(at))
      ? ["."]
      : null;
  }
  const [verb, ...args] = words;
  const name = (verb?.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
  // Wrappers whose command Workit does not follow (a lock file first, a remote host, a typescript),
  // and PowerShell code that is not text here: a script file, an encoded command, `iex`.
  if (
    /^(?:flock|watch|ssh|parallel|script|su|runuser|strace|iex|invoke-expression)$/.test(name) ||
    ((name === "pwsh" || name === "powershell") && powershellOpaque(words))
  )
    return ["."];
  // `%COMSPEC% /c …`: a command named by a cmd variable.
  if (CMD_VAR.test(verb ?? "")) return ["."];
  // `set X=…&& mklink /J %X% …`: a link whose name or target is a cmd variable.
  if (name === "mklink" && args.some((arg) => CMD_VAR.test(arg))) return ["."];
  // `cmd` with no `/c` or `/k` runs the script on its stdin (`echo del x | cmd`).
  if (name === "cmd" && cmdScript(words) === null && !args.includes("/?")) return ["."];
  const files = operands(args);
  const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
  const listed = (named: string[]) => (named.length ? named : ["."]);
  if (name === "unlink" || name === "shred" || name === "mkfifo") return listed(files);
  if (name === "wget") return wgetOutputs(args);
  if (name === "tar") return tarOutputs(args);
  if (name === "unzip")
    return has(/^-[a-zA-Z]*[lptvzZ]/)
      ? null
      : listed(
          args.flatMap((arg, at) =>
            arg.startsWith("-d") ? [arg.slice(2) || args[at + 1] || "."] : [],
          ),
        );
  if (name === "git") return gitOutputs(args);
  // The mode or owner comes first, unless `--reference` names it.
  if (/^(?:chmod|chown|chgrp|chattr)$/.test(name))
    return listed(has(/^--reference/) ? files : files.slice(1));
  if (name === "rsync") {
    const dest = files.at(-1);
    // `host:path` is remote; a drive letter (`C:/…`, `C:\…`) is a local path.
    const remote = /^[\w.@-]*:/.test(dest ?? "") && !/^[A-Za-z]:[\\/]/.test(dest ?? "");
    return dest === undefined ? ["."] : remote ? [] : [dest];
  }
  if (name === "find") {
    const exec = args.findIndex((arg) => /^-(?:exec|execdir|ok|okdir)$/.test(arg));
    const writes =
      has(/^-(?:delete|fprint\w*|fls)$/) || (exec >= 0 && runsWriter(args.slice(exec + 1)));
    const end = args.findIndex((arg) => /^[-(!]/.test(arg));
    return writes ? listed(end < 0 ? args : args.slice(0, end)) : null;
  }
  if (/^[gmn]?awk$/.test(name)) {
    const named: string[] = [];
    const file = has(/^-f$|^--file/);
    let program: string | undefined;
    for (let index = 0; index < args.length; index++)
      if (/^(?:-[ifvFe]|--(?:include|file|assign|field-separator|source))$/.test(args[index]))
        program = /^-e$|^--source$/.test(args[index++]) ? args[index] : program;
      else if (args[index].startsWith("-")) continue;
      else if (program === undefined && !file) program = args[index];
      else named.push(args[index]);
    // In place it writes its files; a program file, `system`, a print to a file or a pipe, or a
    // command's `| getline` may write anywhere.
    if (has(/^-i|^--include/)) return listed(named);
    return file || /system|printf?[^;}\n]*[>|]|\|&?\s*getline/.test(program ?? "")
      ? [".", ...pathsIn(program ?? "")]
      : null;
  }
  if (name === "sed") {
    const scripts: string[] = [];
    let first: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      // A script file runs commands Workit does not read.
      if (/^-[nErsuz]*f|^--file/.test(arg)) return ["."];
      if (/^-[nErsuz]*e$|^--expression$/.test(arg)) scripts.push(args[++index] ?? "");
      else if (arg.startsWith("--expression=")) scripts.push(arg.slice(13));
      else if (/^-l$|^--line-length$/.test(arg)) index++;
      else if (!arg.startsWith("-")) first ??= arg;
    }
    if (!scripts.length && first !== undefined) scripts.push(first);
    // Past `s///` (its `w` or `e` flag kept), `y///` and `/regex/` addresses, a `w`, `W` or `e`
    // command writes a file or runs one.
    const writes = scripts.some((script) =>
      /[wWe]/.test(
        script
          .replace(
            /s(.)(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1([^;}\n]*)/g,
            (_, _at: string, flags: string) => (/[we]/.test(flags) ? "w" : ""),
          )
          .replace(/y(.)(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1/g, "")
          .replace(/\\(.)(?:\\.|(?!\1)[^\\\n])*\1|\/(?:\\.|[^/\\\n])*\//g, ""),
      ),
    );
    if (writes) return [".", ...scripts.flatMap(pathsIn)];
  }
  const inline = (flag: RegExp): string[] | null => {
    // Node runs the last `-e`/`-p` and reads its options anywhere (`-e <code> -r ./f.js`); Python
    // runs the first `-c` and passes the rest as arguments. Every one counts.
    const codes = args.flatMap((arg, at) => (flag.test(arg) ? [at] : []));
    const at = codes[0] ?? -1;
    // No inline flag: the script is a file, or the heredoc it reads on stdin (`python3 - <<'EOF'`).
    if (
      at < 0 &&
      (fed === undefined || !/^(?:-|\/dev\/stdin)?$/.test(scriptArgs(name, args).named ?? ""))
    )
      return null;
    const runs = input.length - args.length - 1;
    // The script, the interpreter's options and arguments, and the environment
    // it is given (`X=/p node -e …`, `NODE_OPTIONS=--require …`).
    const texts = input.map((word, index) =>
      index === runs || (index < runs && !/^\w+\+?=/.test(word)) ? "" : scriptOf(index),
    );
    // `--eval=<code>` holds its code; `-e <code>` is followed by it.
    const joined = (index: number) => args[index].includes("=");
    const code = new Set(codes.map((index) => runs + index + (joined(index) ? 1 : 2)));
    const python = name.startsWith("py");
    let why: string | null = null;
    // Python or Node code with no call that writes, deletes or runs a command changes nothing,
    // unless the command sets a loader (`export NODE_OPTIONS=…` before it).
    if (loads || !/^(?:python[\d.]*|node|bun)$/.test(name)) why = "";
    // The code, then the environment and the options (before Python's code; anywhere for Node).
    const given = [
      ...(at < 0 ? [fed] : []),
      ...codes.map((index) =>
        joined(index) ? texts[runs + index + 1]?.replace(/^[^=]*=/, "") : texts[runs + index + 2],
      ),
    ];
    for (const [index, text] of [
      ...given,
      ...texts
        .slice(0, runs + 1 + (at < 0 || !python ? args.length : at))
        .filter((_, place) => !code.has(place)),
    ].entries())
      why ??=
        text === undefined || text === null
          ? "Workit cannot read its code"
          : writesIn(text, python, index < given.length);
    return why === null
      ? null
      : [
          ".",
          ...pathsIn(fed ?? ""),
          ...texts.flatMap((text, index) =>
            text === undefined ? [unknownVarTarget(input[index])] : pathsIn(text),
          ),
        ];
  };
  if (name === "curl") return curlOutputs(args);
  if (name === "perl") return inline(/^-[a-zA-Z]*[eE]$/);
  // A module (`python3 -m pip install --target …`, `-mpip`, `-Im pip`) runs code Workit does not read.
  if (
    name.startsWith("python") &&
    args.some(
      (arg, at) =>
        /^-[^-m]*m/.test(arg) &&
        ((arg.replace(/^-[^-m]*m/, "") || args[at + 1]) !== "json.tool" ||
          // `json.tool <in> <out>` writes <out>.
          operands(args.slice(at + (arg.length > 2 ? 1 : 2))).filter((word) => !/^\d+$/.test(word))
            .length > 1),
    )
  )
    return [".", ...args.flatMap(pathsIn)];
  // `deno eval`, `tsx -e` and `ts-node -e` run code like `ruby -e`: always a writer.
  if (name === "deno" && operands(args)[0] === "eval") return ["."];
  if (/^(?:python[\d.]*|node|bun|deno|ruby|php|tsx|ts-node)$/.test(name))
    return inline(INLINE_CODE);
  return shellScript(words) === null ? null : ["."];
};

// curl's long options that name a file it writes, matched by any prefix curl
// accepts (`--dump-h`); `--output-dir` is where `-o` and `-O` save, `-K` and
// `-w @file` read options Workit cannot see. `--cookie` itself only reads.
const CURL_LONG = [
  "output",
  "output-dir",
  "cookie-jar",
  "dump-header",
  "trace",
  "trace-ascii",
  "stderr",
  "libcurl",
  "hsts",
  "alt-svc",
  "etag-save",
  "config",
  "write-out",
  "remote-name",
  "remote-name-all",
];
const CURL_SHORT_LONG: Record<string, string> = {
  o: "output",
  c: "cookie-jar",
  D: "dump-header",
  K: "config",
  w: "write-out",
};
// Short options that take a value (the rest of the word, else the next word).
const CURL_SHORT = /^-([^-AbcCdDeEFHKmoPQrtTuUwxXyYz]*)(?:([AbcCdDeEFHKmoPQrtTuUwxXyYz])(.*))?$/s;

/**
 * The files `curl` writes (`-o` under `--output-dir`, `-c`, `-D`, traces, state
 * files, `-w '%output{…}'`), the directory `-O` saves in ("." where it runs),
 * and an unresolvable target for options read from a file; null when it only prints.
 */
const curlOutputs = (args: readonly string[]): string[] | null => {
  const files: string[] = [];
  const named: string[] = [];
  const dirs: string[] = [];
  let remote = false;
  for (let index = 0; index < args.length; index++) {
    const long = /^--([\w.-]+)(?:=(.*))?$/s.exec(args[index]);
    const short = long ? null : CURL_SHORT.exec(args[index]);
    if (short?.[1].includes("O")) remote = true;
    const option = long
      ? long[1] === "cookie"
        ? undefined
        : (CURL_LONG.find((name) => name === long[1]) ??
          CURL_LONG.find((name) => name.startsWith(long[1])))
      : CURL_SHORT_LONG[short?.[2] ?? ""];
    if (option?.startsWith("remote-name")) remote = true;
    if (option === undefined || option.startsWith("remote-name")) {
      if (short?.[2] && !short[3]) index++;
      continue;
    }
    const value = (long ? long[2] : short?.[3]) || args[++index];
    if (option === "config" || (option === "write-out" && value?.startsWith("@")))
      files.push(unknownVarTarget(`curl ${option === "config" ? "-K <config>" : "-w @<format>"}`));
    else if (value === undefined || value === "-") continue;
    else if (option === "output") named.push(value);
    else if (option === "output-dir") dirs.push(value);
    else if (option === "write-out")
      for (const match of value.matchAll(/%output\{(?:>>)?([^}]*)\}/g)) files.push(match[1]);
    else files.push(value);
  }
  for (const name of named) {
    // A relative name saves under `--output-dir`; an absolute one may too.
    if (dirs.length === 0 || /^[/~$]|^[A-Za-z]:[\\/]/.test(name)) files.push(name);
    files.push(...dirs.map((dir) => `${dir}/${name}`));
  }
  if (remote) files.push(...(dirs.length ? dirs : ["."]));
  return files.length > 0 ? files : null;
};

/** The value of the first option matching `option` (`-oX`, `-o X`, `--opt=X`, `--opt X`). */
const valueOf = (args: readonly string[], option: RegExp): string | undefined => {
  const at = args.findIndex((arg) => option.test(arg));
  return at < 0 ? undefined : option.exec(args[at])?.[1] || args[at + 1];
};

/** `wget`'s `-O` (not `-`) and log files, else the directory it saves in (`-P`, "."). */
const wgetOutputs = (args: readonly string[]): string[] => {
  const named = valueOf(args, /^(?:-[a-zA-Z]*O|--output-document=?)(.*)$/s);
  const logs = [/^-[a-zA-Z]*[oa](.*)$/s, /^--(?:output-file|append-output)=?(.*)$/s].flatMap(
    (option) => valueOf(args, option) ?? [],
  );
  if (named === undefined)
    return [...logs, valueOf(args, /^(?:-[a-zA-Z]*P|--directory-prefix=?)(.*)$/s) ?? "."];
  return named === "-" ? logs : [...logs, named];
};

/** `tar`: where it extracts (`-C`, else "."), the archive it creates or changes (`-f`); null to list. */
const tarOutputs = (args: readonly string[]): string[] | null => {
  // Old-style letters (`tar xzf a.tgz`) or short options (`-xzf`); `-C` takes a directory.
  const letters = args
    .filter((arg, at) => (at === 0 && !arg.startsWith("-")) || /^-[a-zA-Z]+$/.test(arg))
    .join("")
    .replaceAll("C", "");
  const long = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
  const extract = /x/.test(letters) || long(/^--(?:extract|get)$/);
  const creates = /[cruA]/.test(letters) || long(/^--(?:create|append|update|concatenate|delete)$/);
  if (!extract && !creates) return null;
  const files: string[] = [];
  if (extract) {
    const dirs = args.flatMap((arg, at) =>
      /^-C|^--directory(?:=|$)/.test(arg)
        ? [arg.replace(/^-C|^--directory=?/, "") || args[at + 1] || "."]
        : [],
    );
    files.push(...(dirs.length ? dirs : ["."]));
  }
  const old = args[0] !== undefined && !args[0].startsWith("-") && args[0].includes("f");
  const archive = old ? args[1] : valueOf(args, /^(?:-[a-zA-Z]*f|--file=?)(.*)$/s);
  if (creates && archive !== undefined && archive !== "-") files.push(archive);
  return files;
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

/** `git fetch [-q|-v] [<remote name> [<branch>]]`'s `rest`: no URL or path, no `:` or `+` refspec, no other option. */
const plainFetch = (rest: readonly string[]): boolean =>
  /^(?:\w[\w.-]*(?: [^-+:\s][^:\s]*)?)?$/.test(
    rest.filter((arg) => !/^-[qv]$|^--(?:quiet|verbose)$/.test(arg)).join(" "),
  );

/** git options before the subcommand, and `git clone|init` options, that take the next word. */
const GIT_VALUE =
  /^(?:-[Ccbouj]|--(?:git-dir|work-tree|namespace|config-env|branch|origin|config|depth|reference(?:-if-able)?|template|separate-git-dir|upload-pack|jobs|filter|initial-branch|object-format))$/;

/**
 * What git writes outside the edit analysis (#790): `init` and `clone` their
 * directory and any `--separate-git-dir`, `worktree add|move|remove|repair`
 * the worktrees they name, `format-patch` its patches, `archive -o`, `bundle
 * create`, any `--output`, a `config` write its file, and `fetch`, `gc` and
 * `branch` writes the repository ("."); paths are under `-C`. Null for the rest.
 */
const gitOutputs = (args: readonly string[]): string[] | null => {
  let at = 0;
  let base: string | undefined;
  for (; args[at]?.startsWith("-"); at += GIT_VALUE.test(args[at]) ? 2 : 1)
    if (args[at] === "-C") base = args[at + 1];
  const [sub = "", ...rest] = args.slice(at);
  if (rest.some((arg) => arg === "--help" || arg === "-h")) return null;
  const names = rest.filter(
    (arg, index) => !arg.startsWith("-") && !GIT_VALUE.test(rest[index - 1] ?? ""),
  );
  const has = (pattern: RegExp) => rest.some((arg) => pattern.test(arg));
  const files: string[] = [];
  const output = valueOf(
    rest,
    sub === "archive" ? /^(?:-o|--output=?)(.*)$/s : /^--output=?(.*)$/s,
  );
  if (output !== undefined) files.push(output);
  // `init` makes its directory the repository: the directory itself, not git run in it.
  if (sub === "init") files.push(names[0] ?? "./");
  if (sub === "init" || sub === "clone") {
    const separate = valueOf(rest, /^--separate-git-dir=?(.*)$/s);
    if (separate !== undefined) files.push(separate);
  }
  // `worktree add|move|remove|repair` write the worktrees they name (repair: this one by default).
  if (sub === "worktree") {
    // Its operands, past `-b`/`-B`/`--reason` values; all after `--`.
    const end = rest.includes("--") ? rest.indexOf("--") : rest.length;
    const named = [
      ...rest
        .slice(1, end)
        .filter(
          (arg, index, words) =>
            !arg.startsWith("-") && !/^(?:-[bB]|--reason)$/.test(words[index - 1] ?? ""),
        ),
      ...rest.slice(end + 1),
    ];
    const count = { add: 1, move: 2, remove: 1, repair: named.length || 1 }[rest[0] ?? ""] ?? 0;
    files.push(...(named.length ? named : ["."]).slice(0, count));
  }
  if (sub === "clone")
    files.push(
      names[1] ??
        names[0]
          ?.replace(/(?:\.git)?[\\/]*$/, "")
          .split(/[\\/:]/)
          .at(-1) ??
        ".",
    );
  if (sub === "format-patch" && !has(/^--stdout$/))
    files.push(valueOf(rest, /^(?:-o|--output-directory=?)(.*)$/s) ?? ".");
  if (sub === "bundle" && names[0] === "create" && names[1]) files.push(names[1]);
  if (sub === "config" && configWrites(rest))
    files.push(
      has(/^--global$/)
        ? "~/.gitconfig"
        : has(/^--system$/)
          ? "/etc/gitconfig"
          : (valueOf(rest, /^(?:-f|--file=?)(.*)$/s) ?? "."),
    );
  const branchWrite =
    has(/^-[a-zA-Z]*[dDfmMcCu]|^--(?:delete|force|move|copy|set-upstream|unset-upstream|edit)/) ||
    (names.length > 0 &&
      !has(
        /^-[a-zA-Z]*[lavr]|^--(?:list|all|remotes|verbose|show|contains|no-contains|merged|no-merged|points-at|format|sort)/,
      ));
  if ((sub === "fetch" && !plainFetch(rest)) || sub === "gc" || (sub === "branch" && branchWrite))
    files.push(".");
  if (base === undefined) return files.length ? files : null;
  const under = (file: string) =>
    file === "."
      ? `${base}/${OPAQUE_TARGET}git`
      : /^[/~$]|^[A-Za-z]:[\\/]/.test(file)
        ? file
        : `${base}/${file}`;
  return files.length ? files.map(under) : null;
};

/**
 * The paths an inline script or its arguments spell out: every absolute or
 * `~/` path, and every relative one that climbs with `..`. An interpreter's
 * inline script may write anywhere it names, so each counts as a change, with
 * the directory it runs in.
 */
const PATHS = /(?<![\w.~:/$-])(?:~\/|\/|[A-Za-z]:\/|\.\.(?:\/|$))[^\s'"`$),;:*?<>|\\[\]{}]*/g;
const pathsIn = (text: string): string[] => [...text.matchAll(PATHS)].map((match) => match[0]);

/**
 * `ln`'s link sources, resolved as the link will: a relative symbolic source
 * against the directory the link lands in. Writes through such a link change
 * its source, so an implementer's links are judged by where they point.
 */
const linkSources = (args: readonly string[], at: (file: string) => string | null): string[] => {
  const names = operands([...args]);
  const into = args.findIndex((arg) => /^-[a-zA-Z]*t$/.test(arg));
  const dest = into >= 0 ? args[into + 1] : names.length > 1 ? names.at(-1) : ".";
  const sources = names.filter((name, index) =>
    into >= 0 ? name !== dest : index < names.length - 1 || names.length === 1,
  );
  const target = dest === undefined ? null : at(dest);
  const symbolic = args.some((arg) => /^-[a-zA-Z]*s|^--symbolic$/.test(arg));
  const base =
    target === null
      ? null
      : into >= 0 || sources.length > 1 || existsSync(target) || /[\\/]$/.test(dest ?? "")
        ? target
        : path.dirname(target);
  return sources.flatMap((source) => {
    if (symbolic && base !== null && !path.isAbsolute(homeExpanded(source)))
      return [path.resolve(base, source)];
    const resolved = at(source);
    return resolved ? [resolved] : [];
  });
};

const commandName = (word: string) => (word.split(/[\\/]/).at(-1) ?? "").toLowerCase();

/** The commands `xargs` or `parallel` runs, stdin's words filled in; any other command as it is. */
const fedRuns = (words: readonly string[], fed: string | undefined): string[][] => {
  const run = words.slice(
    Math.max(
      0,
      words.findIndex((word) => word === "xargs" || !PREFIXES.has(word)),
    ),
  );
  const name = commandName(run[0] ?? "");
  if (name === "xargs") return xargsCommands(run, fed);
  if (name !== "parallel") return [run];
  return parallelCommands(
    fed === undefined || run.includes(":::")
      ? run
      : [...run, ":::", ...fed.split("\n").filter(Boolean)],
  );
};

/** The script `cmd /c "…"` or `pwsh -c "…"` runs (PowerShell's tokenizer splits its statements). */
const windowsScript = (input: readonly string[], stdin: string | undefined): string | null => {
  const words = input.slice(
    Math.max(
      0,
      input.findIndex((word) => !PREFIXES.has(word)),
    ),
  );
  const name = commandName(words[0] ?? "").replace(/\.exe$/, "");
  if (name === "cmd") return cmdScript(words);
  return name === "pwsh" || name === "powershell" ? powershellScript(words, stdin) : null;
};

const WINDOWS_LINK_TYPE = /^(?:symboliclink|junction|hardlink)$/i;

/**
 * The paths a link or mount command reaches (resolved by `at`/`atAll`), each
 * checked by the registry guard as a source (LINK_SOURCE): `ln` (a relative
 * symbolic source from the link's dir and from here), `cp -l|-s`, `mount`,
 * `bindfs` (every operand), `install -l`, `rsync --link-dest` (from here and
 * from the destination), and on Windows `mklink` and
 * `New-Item`/`ni -ItemType SymbolicLink|Junction|HardLink` (both paths).
 */
const linkReach = (
  verb: string,
  args: string[],
  at: (file: string) => string | null,
  atAll: (file: string) => string[],
): string[] => {
  const all = (files: readonly string[]) => files.flatMap((file) => atAll(file));
  const names = operands(args);
  if (verb === "mount" || verb === "bindfs") return all(names);
  if (
    verb === "ln" ||
    (verb === "cp" && args.some((arg) => /^-[a-zA-Z]*[ls]|^--(?:link|symbolic-link)$/.test(arg)))
  )
    return [...linkSources(args, at), ...all(names.length < 2 ? names : names.slice(0, -1))];
  if (verb === "install") {
    const flag = args.findIndex((arg) => arg.startsWith("-l"));
    if (flag < 0) return [];
    const rest = operands(
      args.filter((_, index) => index !== flag && (args[flag] !== "-l" || index !== flag + 1)),
    );
    return all(rest.slice(0, -1));
  }
  if (verb === "rsync") {
    const dest = names.at(-1);
    return args.flatMap((arg, index) => {
      const match = /^--link-dest(?:=(.*))?$/s.exec(arg);
      const dir = match ? (match[1] ?? args[index + 1]) : undefined;
      if (!dir) return [];
      // A relative dir is read from the destination.
      return [...atAll(dir), ...(dest && !path.isAbsolute(dir) ? atAll(path.join(dest, dir)) : [])];
    });
  }
  if (verb === "mklink") return all(args.filter((arg) => !/^\/[dhj]$/i.test(arg)));
  if (
    (verb === "new-item" || verb === "ni") &&
    args.some((arg) => WINDOWS_LINK_TYPE.test(arg.replace(/^-[\w-]+:/, "")))
  )
    return all(
      args.flatMap((arg) => {
        // `-Target:C:\x` holds its value; another flag is a name.
        const value = arg.startsWith("-") ? /^-[\w-]+:(.+)$/s.exec(arg)?.[1] : arg;
        return value && !WINDOWS_LINK_TYPE.test(value) ? [value] : [];
      }),
    );
  return [];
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
  const targets: string[] = [];
  let unknown = false;
  for (const segment of segmentsOf(command)) {
    const inner = deeper(wrappedScript(segment.words), depth);
    if (inner !== null) {
      const nested = shellWrites(inner, depth + 1);
      if (nested.writes && nested.targets === null) unknown = true;
      else if (nested.targets) targets.push(...nested.targets);
    }
    targets.push(
      ...segment.redirects.filter((item) => !/^\/dev\/(?:null|stdout|stderr|tty)$/.test(item)),
    );
    const edits = editsOf(segment.words);
    if (edits === null) unknown = true;
    else targets.push(...edits);
  }
  if (!unknown && targets.length === 0) return { writes: false, targets: null };
  return { writes: true, targets: unknown ? null : targets };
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
const DIR_TARGET = ".workit-live-target";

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

/**
 * For an implementer's confinement: a placeholder file name, then the command's
 * name (URI-encoded), standing for the directory a writer Workit cannot see
 * into (an interpreter's inline script, a `-c` shell, `curl -O`) runs in.
 */
export const OPAQUE_TARGET = ".workit-runs-";

/**
 * A placeholder file name for a file an interpreter's code writes under a
 * guarded dir, built from a value Workit cannot resolve (#837).
 */
const UNRESOLVED_TARGET = ".workit-unresolved-target";
/** Stands under a path a command links or mounts (`<source>/.workit-link-source`): the registry guard asks whether it is or holds a guarded path. */
const LINK_SOURCE = ".workit-link-source";
/** Stands under a path a command removes or moves away (#984): the ledger guard asks whether it is or holds a ledger. */
const REMOVED_SOURCE = ".workit-removed-source";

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

/**
 * The directories mutating git commands in `command` run in (raw-git's
 * analysis: `cd`/`pushd`, groups, `-C`, env and wrapper prefixes, `bash -c`,
 * `$(…)`, `eval`, `xargs`, `find -exec`, PowerShell, `cmd /c`). A command
 * whose directory cannot be known is skipped, never denied.
 */
const gitMutationDirs = (cwd: string, command: string, dialect: ShellDialect): string[] => {
  let invocations: readonly RawInvocation[];
  try {
    invocations = rawInvocations(command, dialect);
  } catch {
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
 * Stands for a directory an implementer's command moved to but the analysis
 * cannot name (`cd -`, `cd "$X"`, a bare `popd`): a write that lands under it
 * is denied by `confineImplementer`, as the shell may be anywhere.
 */
export const UNKNOWN_DIR = path.resolve(path.parse(process.cwd()).root, ".workit-unknown-dir");

/**
 * A `cd` operand resolved against `dir`. A target that cannot be known is
 * undefined, or `UNKNOWN_DIR` when `strict`.
 */
const cdInto = (
  dir: string | undefined,
  words: string[],
  strict = false,
  vars: ReadonlyMap<string, string> = new Map(),
  globs = false,
): string | undefined => {
  const lost = strict ? UNKNOWN_DIR : undefined;
  const found = words.slice(1).find((word) => !word.startsWith("-") || word === "-");
  const named = found === undefined ? undefined : expandVars(found, vars);
  // Only a leading `~` or `$HOME` expands; a mid-path `~` is literal (Windows 8.3
  // short names like RUNNER~1).
  const target = named === undefined ? undefined : homeExpanded(named);
  if (target === "-" || (target && (globs ? /^~|[$`]/ : /^~|[$`*?]/).test(target))) return lost;
  if (dir === undefined) return lost;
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

/**
 * Where a variable reference stands in a path Workit cannot resolve: a write
 * under it is denied by `confineImplementer`, naming the references
 * (each URI-encoded, joined by `+`, in one path segment).
 */
export const UNKNOWN_VAR = path.resolve(path.parse(process.cwd()).root, ".workit-unknown-var");

const REFERENCE = /\$\{(\w+)[^}]*\}|\$(\w+)|\$\([^)]*\)?|`[^`]*`?/g;

/** The variable references and substitutions left in `text`, as written (`$T`, `$(cat f)`). */
export const unresolvedRefs = (text: string): string[] => [
  ...new Set(
    [...text.matchAll(REFERENCE)].map((match) => {
      const name = match[1] ?? match[2];
      return name === undefined ? match[0] : `$${name}`;
    }),
  ),
];

const unknownVarTarget = (text: string): string => {
  const refs = unresolvedRefs(text);
  return path.join(
    UNKNOWN_VAR,
    (refs.length > 0 ? refs : [text]).map(encodeURIComponent).join("+"),
  );
};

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

/** A leading `~`, `$HOME` or `${HOME}` the shell would expand. */
const homeExpanded = (file: string): string => {
  const match = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(file);
  return match ? (process.env.HOME || os.homedir()) + file.slice(match[0].length) : file;
};

/**
 * How far segmentTargets looks: false, the edit analysis; true, an
 * implementer's confinement (opaque writers, `-c` scripts, unknowns as
 * placeholders); "registry", that plus what only the registry guard reads
 * (eval, a heredoc-fed shell, a scripted editor, a script held in a variable).
 */
type Strict = boolean | "registry";

/**
 * Per top-level segment, the files it writes (redirects, `touch`, `rm`,
 * `sed -i`…) and `workit git commit|branch|stage|unstage`, resolved against the
 * directory that segment runs in (`cd`, `pushd`/`popd`, `( … )` groups). A
 * relative target in an unknown directory is skipped.
 */
const segmentTargets = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
  depth = 0,
  strict: Strict = false,
  inherited: ReadonlyMap<string, string> = new Map(),
): string[] => {
  const targets: string[] = [];
  // Scripts this command writes from a heredoc (`cat > t.sh <<'EOF'`), by path.
  const written = new Map<string, string>();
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
    expansions(file, vars, loops).flatMap((text) => {
      const home = homeExpanded(text);
      if (strict && unresolvedRefs(home).length > 0) return [unknownVarTarget(home)];
      if (path.isAbsolute(home)) return [home];
      return base === undefined ? [] : [resolvedUnder(base, home)];
    });
  const at = (file: string): string | null => {
    const all = atAll(file);
    return all.length > 1 ? unknownVarTarget(file) : (all[0] ?? null);
  };
  /** A reference the command spells without a `\\` before its `$` somewhere: the shell expands it. */
  const unescaped = (ref: string): boolean => {
    const name = /^\$(\w+)$/.exec(ref)?.[1];
    return (
      name === undefined || new RegExp(`(?<!\\\\)\\$(?:${name}(?!\\w)|\\{${name}\\b)`).test(command)
    );
  };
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
      dir !== UNKNOWN_DIR &&
      statSync(dir, { throwIfNoEntry: false })?.isDirectory()
    )
      vars.set("PWD", dir);
    else vars.delete("PWD");
  };
  const lost = () => {
    dir = strict ? UNKNOWN_DIR : undefined;
    stack = [];
    moved(false);
  };
  const assigned = (value: string): string | null => {
    const made = mktempPath(value, dir);
    if (made !== null) return made;
    // `$(pwd)` prints the directory it runs in, when Workit knows it.
    if (/^(?:\$\(\s*pwd\s*\)|`pwd`)$/.test(value) && !redefined && dir !== UNKNOWN_DIR)
      return dir ?? null;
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
    // The segment whose output this one reads (`a | b`).
    const before = segments[segments.indexOf(segment) - 1];
    const feeder = before?.pipe ? before : undefined;
    const keywords = segment.words.length - body.length;
    for (const keyword of segment.words.slice(0, keywords))
      if (OPENS.has(keyword)) nesting++;
      else if (CLOSES.has(keyword)) nesting = Math.max(0, nesting - 1);
    const loop = segment.words.slice(0, keywords).lastIndexOf("for");
    if (loop >= 0) {
      const [name = "", keyword, ...items] = segment.words.slice(loop + 1);
      const expanding = new Set(segment.expands ?? []);
      // The registry guard expands a glob item the way the shell will (`for d in .git/w*`).
      const globbedItem = (item: string): string[] | null =>
        strict === "registry" && dir !== undefined && /[*?[]/.test(item)
          ? expandGlob(path.resolve(dir, homeExpanded(item)))
          : null;
      const list = items.flatMap(
        (item, index) =>
          globbedItem(item) ??
          (expanding.has(loop + 3 + index) ? listWords(item) : [listWord(homeExpanded(item))]),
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
    if (moves && strict && nesting > 0) {
      dir = UNKNOWN_DIR;
      moved(false);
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
      dir = cdInto(dir, words, Boolean(strict), vars, strict === "registry");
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
      dir = cdInto(dir, words, Boolean(strict), vars, strict === "registry");
      moved(plain);
      continue;
    }
    if (POPD.has(name)) {
      dir = stack.length ? stack.pop() : strict ? UNKNOWN_DIR : undefined;
      moved(plain);
      continue;
    }
    const literal = deeper(
      wrappedScript(words) ?? (strict ? shellScript(pastLead(words)) : null),
      depth,
    );
    // `S='…'; bash -c "$S"`: the script a variable set in this command holds.
    const held = literal !== null && strict === "registry" ? expansions(literal, vars, loops) : [];
    const inner = held.length === 1 ? held[0] : literal;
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
            strict,
            runIn === dir ? vars : unPwd(),
          ),
        );
    // `cmd /c "cd x && mklink …"`, `pwsh -c "a; b"`: every statement of the script.
    const windows = strict ? deeper(windowsScript(words, segment.stdin?.join("\n")), depth) : null;
    // A cmd target spelled `%X%` or `!X!` (`set X=…&& mklink /J %X% …`) is a value Workit does not read.
    const cmd = /^cmd(?:\.exe)?$/.test(commandName(pastLead(words)[0] ?? ""));
    // `pwsh -c "$S"`: a script the shell expands first is text Workit does not read.
    if (windows !== null && dir !== undefined && dialect === "posix" && segment.expands?.length)
      targets.push(placeholderIn(dir, `${OPAQUE_TARGET}${commandName(pastLead(words)[0] ?? "")}`));
    if (windows !== null && dir !== undefined)
      for (const file of segmentTargets(dir, windows, "powershell", depth + 1, strict, vars))
        targets.push(cmd && CMD_VAR.test(file) ? placeholderIn(dir, `${OPAQUE_TARGET}cmd`) : file);
    // `sudo -u U cp …`, `timeout 5 bash -c …`, `! cp …`: the wrapped command, judged on its own.
    const bare = strict ? deeper(unwrapped(words), depth) : null;
    if (bare?.length && dir !== undefined)
      targets.push(
        ...segmentTargets(
          dir,
          bare
            .flatMap((word) => expansions(word, vars, loops))
            .map(quoteWord)
            .join(" "),
          "posix",
          depth + 1,
          strict,
          vars,
        ),
      );
    // At MAX_SCRIPT_DEPTH a segment is read as before; a script it runs is one level too deep.
    if (strict === "registry" && dir !== undefined) {
      const run = words.slice(
        Math.max(
          0,
          words.findIndex((word) => !PREFIXES.has(word)),
        ),
      );
      const [verb = "", ...args] = run.map((word, index) =>
        index ? word : (word.split(/[\\/]/).at(-1) ?? "").toLowerCase(),
      );
      const fed = segment.stdin?.join("\n");
      if (fed !== undefined)
        for (const file of segment.redirects)
          for (const into of atAll(file)) written.set(into, fed);
      // A script file, read now (up to 256 KB), or the heredoc this command wrote it from.
      const read = (file: string): string[] =>
        atAll(file).flatMap((script) => {
          const made = written.get(script);
          if (made !== undefined) return [made];
          try {
            // Only a regular file: a FIFO or a device would block the hook.
            const stat = statSync(script);
            const text =
              stat.isFile() && stat.size <= 262_144 ? readFileSync(script, "utf8") : "\0";
            return text.includes("\0") ? [] : [text];
          } catch {
            return [];
          }
        });
      // `/dev/stdin` (like `-`) is the heredoc the command feeds it, never the hook's own stdin.
      const { named: operand, preloads } = scriptArgs(verb, args);
      const named = operand === "/dev/stdin" ? undefined : operand;
      // What a literal producer pipes in: `echo`/`printf` words (a printf format
      // too, which may be the script itself), `cat` of a heredoc or files.
      const maker = feeder ? commandWords(feeder.words) : [];
      const [format = "", ...values] = maker.slice(1);
      let filled = 0;
      // printf's `%s`, `%b`, `%q` take its arguments in order; the arguments count on their own too.
      const printed = format.replace(/%[sbq]/g, () => values[filled++] ?? "");
      const piped: string[] = /^(?:echo|printf)$/.test(maker[0] ?? "")
        ? [[maker[0] === "printf" ? printed : format, ...values].join("\n").replaceAll("\\n", "\n")]
        : maker[0] === "cat"
          ? [...(feeder?.stdin ?? []), ...operands(maker.slice(1)).flatMap(read)]
          : [];
      const inputs = (segment.inputs ?? []).filter((file) => file !== "/dev/null");
      // `eval`, `trap '<script>' SIG` and `alias n='<script>'` hold shell text.
      const shells: string[] =
        verb === "eval"
          ? [args.join(" ")]
          : verb === "trap"
            ? args.slice(0, 1)
            : verb === "alias"
              ? args.map((arg) => arg.replace(/^[^=]*=/, ""))
              : [];
      const others: string[] = [];
      if (SCRIPT_SHELLS.has(verb) || verb === "." || verb === "source") {
        // No script operand: the heredoc, or the file `<` feeds it (`bash < x.sh`).
        if (named === undefined && shellScript(run) === null)
          shells.push(...(segment.stdin ?? []), ...inputs.flatMap(read), ...piped);
        else if (named !== undefined && shellScript(run) === null) shells.push(...read(named));
        shells.push(...preloads.flatMap(read));
      } else if (INTERPRETERS.test(verb)) {
        // Inline code (`-c`, `-e`) is judged like a script file.
        const code = args.findIndex((arg) => INLINE_CODE.test(arg));
        // As the shell expands it (`"…$HOME/…"`); `--eval=<code>` holds it.
        if (code >= 0)
          others.push(
            ...expansions(
              args[code].includes("=") ? args[code] : (args[code + 1] ?? ""),
              vars,
              loops,
            ),
          );
        // A script file, or the heredoc it reads on stdin (`python3 <<EOF`).
        others.push(
          ...(named === undefined
            ? [...(segment.stdin ?? []), ...inputs.flatMap(read), ...piped]
            : read(named)),
          ...preloads.flatMap(read),
        );
      } else if (/[\\/]/.test(run[0] ?? ""))
        // `./x.sh`: its shebang names the interpreter.
        for (const text of read(run[0]))
          (/^#!.*\b(?:python|node|bun|deno|ruby|perl|php)/.test(text) ? others : shells).push(text);
      deeper(shells.length || others.length ? shells : null, depth);
      for (const script of shells)
        targets.push(...segmentTargets(dir, script, "posix", depth + 1, strict, vars));
      for (const raw of others) {
        // Comment lines (`#`, `//`, `*`) are not code.
        const text = raw.replace(/^\s*(?:#(?!!)|\/\/|\/?\*).*$/gm, "");
        // `'.config', 'workit', 'x.json'`, `".config" / "workit"`: literals a join puts together.
        const joined = [
          ...text.matchAll(/(?:["'][^"'\s,*?[]+["']\s*[,/+]\s*)+["'][^"'\s,*?[]+["']/g),
        ].map(({ 0: literals, index }) => ({
          word: literals.replace(/["']\s*[,/+]\s*["']/g, "/").replace(/["']/g, ""),
          index,
        }));
        // Each path as spelled, and each under the home dir (`home + "/.config/…"`); a
        // config dir or registry root counts unless only read (rootUse), as a file
        // under it Workit cannot resolve when the code builds a path from it.
        // Only code that reads the home dir itself builds a path under it.
        const homes = /homedir\(|expanduser\(|Path\.home\(|['"]HOME['"]|env\.HOME|\$HOME|~/.test(
          text,
        );
        const under = (word: string) =>
          homes ? [path.join(homeExpanded("~"), word.replace(/^~/, ""))] : [];
        const found = [
          ...[...text.matchAll(PATHS)].flatMap(({ 0: word, index }) =>
            [...atAll(word), ...under(word)].map((file) => ({ file, index })),
          ),
          ...joined.flatMap(({ word, index }) => under(word).map((file) => ({ file, index }))),
        ];
        for (const { file, index } of found) {
          const use = isRoot(file) ? rootUse(text, index) : "takes";
          if (use !== "reads")
            targets.push(use === "builds" ? path.join(file, UNRESOLVED_TARGET) : file);
        }
      }
      // An editor writes only when it runs commands: `-c`, `+cmd`, `-s`, ex mode or stdin.
      if (
        depth < MAX_SCRIPT_DEPTH &&
        /^(?:n?vim?|ex|ed|emacs)$/.test(verb) &&
        (segment.stdin ||
          inputs.length > 0 ||
          feeder ||
          args.some(
            (arg, index) =>
              /^(?:-[a-zA-Z]*[se]|--(?:batch|eval|script))$/.test(arg) ||
              (/^(?:-c|--cmd)$/.test(arg) && !inertEdit(args[index + 1] ?? "")) ||
              (arg.startsWith("+") && !inertEdit(arg.slice(1) || "1")),
          ))
      )
        for (const file of operands(args)) targets.push(...atAll(file));
      // A link reaches its source: a write through it lands there, even one later
      // in this command, before the link exists.
      // `xargs` or `parallel` fills in the words its stdin feeds it (a heredoc, a here-string, `echo … |`).
      const feed = fed === undefined && !piped.length ? undefined : [fed, ...piped].join("\n");
      for (const [linker = "", ...rest] of depth < MAX_SCRIPT_DEPTH ? fedRuns(words, feed) : [])
        for (const source of linkReach(commandName(linker), rest, at, atAll))
          targets.push(path.join(source, LINK_SOURCE));
    }
    if (strict && dir !== undefined) {
      const runIn = dir;
      for (const sub of (segment.subs?.length && deeper(segment.subs, depth)) || [])
        targets.push(...segmentTargets(runIn, sub, dialect, depth + 1, strict, vars));
      const expanding = new Set(segment.expands ?? []);
      const stdin = segment.stdin?.join("\n");
      const scriptOf = (index: number): string | undefined => {
        const word = body[index];
        if (word === undefined || !expanding.has(keywords + index)) return word;
        // A loop variable stands for each of its words: the paths in any of them count.
        const all = expansions(word, vars, loops);
        return all.some((text) => unresolvedRefs(text).some(unescaped))
          ? undefined
          : all.join("\n");
      };
      const opaque = segment.unanalyzable
        ? ["."]
        : inner === null
          ? opaqueWrites(
              body,
              scriptOf,
              // A heredoc's text, unless an unquoted one may expand a `$` or backtick in it;
              // an unquoted one joins a backslash-newline (`os.sys\⏎tem`).
              stdin &&
                (/<<-?[ \t]*[^'"\\\s]/.test(command.replaceAll("\\\n", ""))
                  ? /[$`]/.test(stdin)
                    ? null
                    : stdin.replaceAll("\\\n", "")
                  : stdin),
              /\b(?:NODE_OPTIONS|PYTHON[A-Z]+)\b/.test(command),
            )
          : null;
      // Named by the command it runs, past wrappers such as `env` or `sudo`.
      const ran = words.findIndex((word) => word === "xargs" || !PREFIXES.has(word));
      const runner = words[ran];
      // A command named by a variable (`c=curl; $c -o …`) may write anything.
      if (
        runner !== undefined &&
        expanding.has(keywords + lead + ran) &&
        unresolvedRefs(homeExpanded(runner)).length > 0
      )
        targets.push(unknownVarTarget(runner));
      const here = segment.unanalyzable
        ? DIR_TARGET
        : `${OPAQUE_TARGET}${encodeURIComponent(runner?.split(/[\\/]/).at(-1) ?? "a command")}`;
      // An interpreter's code is judged with its calls above (rootUse), not here.
      const quiet = strict === "registry" && INTERPRETERS.test(runner?.split(/[\\/]/).at(-1) ?? "");
      for (const file of opaque ?? [])
        for (const resolved of atAll(file))
          if (!quiet || !isRoot(resolved))
            targets.push(
              file === "."
                ? placeholderIn(resolved, here)
                : path.basename(resolved).startsWith(OPAQUE_TARGET)
                  ? placeholderIn(path.dirname(resolved), path.basename(resolved))
                  : resolved,
            );
      // A shell or `source` reading its script on stdin (`bash <<'EOF'`, `sh -s`, `. /dev/stdin
      // <<EOF`) runs the heredoc, and `eval` runs its words: each is read like the command itself,
      // as a judge's is. A script from a process substitution (`bash <(…)`) is text Workit cannot see.
      const [shell = "", ...shellArgs] = pastLead(words);
      const verb = (shell.split(/[\\/]/).at(-1) ?? "").toLowerCase();
      const named =
        (SCRIPT_SHELLS.has(verb) || verb === "source" || verb === ".") &&
        shellScript([verb, ...shellArgs]) === null
          ? (scriptArgs(verb, shellArgs).named ?? "")
          : null;
      if (verb === "eval" && deeper(shellArgs.length ? shellArgs : null, depth))
        targets.push(
          ...segmentTargets(runIn, shellArgs.join(" "), dialect, depth + 1, strict, vars),
        );
      else if (named !== null && /^<\(|^\/dev\/fd\/[1-9]/.test(named))
        targets.push(placeholderIn(runIn, `${OPAQUE_TARGET}${verb}`));
      else if (
        segment.stdin &&
        named !== null &&
        /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)?$/.test(named) &&
        deeper(segment.stdin, depth)
      )
        for (const script of segment.stdin)
          targets.push(...segmentTargets(runIn, script, dialect, depth + 1, strict, vars));
      const ln = words.findIndex((word) => /^ln$/i.test(word.split(/[\\/]/).at(-1) ?? ""));
      const lnArgs = words.slice(ln + 1);
      // A hard link is a second name for its source. The registry guard judges every
      // link's source above (LINK_SOURCE), a symbolic one included.
      if (
        ln >= 0 &&
        words.slice(0, ln).every((word) => PREFIXES.has(word)) &&
        (strict !== "registry" || !lnArgs.some((arg) => /^-[a-zA-Z]*s|^--symbolic$/.test(arg)))
      )
        targets.push(...linkSources(lnArgs, at));
    }
    const edits = editsOf(body);
    if (edits === null) {
      if (dir !== undefined) targets.push(placeholderIn(dir, DIR_TARGET));
    }
    if (strict === "registry") {
      const { files: gone, find, verb } = removalsOf(body);
      for (const root of gone) {
        const removal: Removal = {
          verb,
          written: root,
          ...(find ? { find: { root, tests: find.tests } } : {}),
        };
        for (const file of atAll(root))
          targets.push(
            path.join(file, `${REMOVED_SOURCE}~${encodeURIComponent(JSON.stringify(removal))}`),
          );
      }
    }
    for (const file of [...segment.redirects, ...(edits ?? [])])
      // PowerShell's `$null` and cmd's `nul` discard what is written to them.
      if (
        !/^\/dev\/(?:null|stdout|stderr|tty)$/.test(file) &&
        !(dialect === "powershell" && /^(?:\$null|nul)$/i.test(file))
      )
        targets.push(...atAll(file));
    if (dir !== undefined)
      for (const invocation of workitInvocations(body.map(quoteWord).join(" "), "posix")) {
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
 * `strict` (an implementer's confinement) also reads `-c` shell scripts and
 * `$(…)`, counts writers the analysis cannot see in the directory they run
 * in, and judges `ln` sources. Absolute paths; [] when the command cannot be
 * analysed (fail open), except a script nested past MAX_SCRIPT_DEPTH, which
 * throws ScriptDepthError (fail closed).
 */
export const shellMutationTargets = (
  cwd: string,
  command: string,
  dialect: ShellDialect = "posix",
  strict: Strict = false,
): string[] => {
  try {
    // The registry guard reads a name the command does not set from the hook's own environment.
    const env = new Map(
      strict === "registry"
        ? [
            ...[...command.matchAll(/\$\{?([A-Za-z_]\w*)/g)]
              .filter((match) => !/^(?:OLD)?PWD$/.test(match[1]))
              .map((match): [string, string] => [match[1], process.env[match[1]] ?? ""]),
            // `$PWD` is the dir the command starts in, not the hook's own.
            ["PWD", cwd] as [string, string],
          ]
        : [],
    );
    return recording(() => [
      ...segmentTargets(cwd, command, dialect, 0, strict, env),
      ...gitMutationDirs(cwd, command, dialect).map((dir) => placeholderIn(dir, DIR_TARGET)),
    ]);
  } catch (error) {
    // Past the nesting cap the command is unanalyzable for every guard, not only the registry's.
    if (strict === "registry" || error instanceof ScriptDepthError) throw error;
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

/** One target per directory. */
const guarded = (targets: readonly string[]): string[] => {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const dir = path.dirname(target);
    if (seen.has(dir)) return false;
    seen.add(dir);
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
/**
 * A guarded registry; "link", a symlink chain too long to follow, which may
 * reach one; or "holds", a link or mount source that holds one.
 */
type Denied = Registry | "link" | "holds" | "removes";

/** The config files only the user writes: grants and the seal that vouches for them (#819). */
const CONFIG_FILES = ["workspaces.json", SEAL_FILE];

/** The config dirs whose workspaces.json is guarded: this env's and the account home's (grants). */
const configDirs = (): string[] => [resolveConfigDir(), grantsDir()];

/**
 * The guarded paths a glob `target` may expand to, matched segment by
 * segment (`*`, `?`, `[…]`) against the state registries Workit lists in
 * its own state dir and the config files; the user's tree is never globbed.
 */
const globbed = (cwd: string, target: string, state: string, configs: string[]): string[] => {
  if (!/[*?[]/.test(target)) return [];
  // The literal prefix through the same canonical form as the guarded paths
  // (symlinks, Windows 8.3 short names such as RUNNER~1); the glob segments as written.
  const raw = path.resolve(cwd, target).split(path.sep);
  const literal = raw.findIndex((part) => /[*?[]/.test(part));
  const pattern = [
    ...canonical(raw.slice(0, literal).join(path.sep) || path.sep)
      .replace(/[\\/]+$/, "")
      .split(path.sep),
    ...raw.slice(literal),
  ];
  const segment = (glob: string, name: string) => {
    try {
      return new RegExp(
        // Like the shell, `*` and `?` never match a leading dot unless the pattern spells it.
        `^${glob.startsWith(".") ? "" : "(?!\\.)"}${glob
          .replace(/[.+^$(){}|\\]/g, "\\$&")
          .replace(/\[!/g, "[^")
          .replaceAll("*", ".*")
          .replaceAll("?", ".")}$`,
        CASE_INSENSITIVE ? "i" : "",
      ).test(name);
    } catch {
      // `x[`, `x[z-a]`: no glob the shell expands, so it names no guarded file.
      return false;
    }
  };
  const hit = (file: string, below: boolean) => {
    const parts = canonical(file).split(path.sep);
    return (
      (below ? pattern.length >= parts.length : pattern.length === parts.length) &&
      parts.every((part, index) => segment(pattern[index], part))
    );
  };
  let roots: string[] = [];
  try {
    roots = readdirSync(state).filter((name) => STATE_ROOT.test(name));
  } catch {
    // No state dir yet: no registry to hit.
  }
  return [
    ...roots.map((name) => path.join(state, name)).filter((root) => hit(root, true)),
    ...configs
      .flatMap((dir) => [dir, ...CONFIG_FILES.map((name) => path.join(dir, name))])
      .filter((file) => hit(file, false)),
  ];
};

/** A guarded name directly under `<state>`: a registry, or a Workit store and its -wal and -shm. */
const STATE_ROOT =
  /^(?:issued|approvals$|verdicts$|agent-stamps$|(?:workit|threads|index)\.db|hook-denials\.spool)/;

/** The device and inode of each guarded file (the config files, files in the state registries), bounded. */
const guardedInodes = (state: string, configs: string[]): Map<string, Registry> => {
  const seen = new Map<string, Registry>();
  let budget = 2000;
  const add = (file: string, registry: Registry) => {
    if (budget-- <= 0) return;
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) seen.set(`${stat.dev}:${stat.ino}`, registry);
    else if (stat?.isDirectory())
      for (const name of readdirSync(file)) add(path.join(file, name), registry);
  };
  try {
    for (const dir of configs) for (const name of CONFIG_FILES) add(path.join(dir, name), "grants");
    for (const name of readdirSync(state))
      if (STATE_ROOT.test(name))
        add(
          path.join(state, name),
          name === "approvals" ? "approvals" : name.startsWith("issued") ? "issued" : "ledger",
        );
    // A non-git folder's ledger and store.db* (<state>/folders/<slug>/).
    for (const slug of readdirSync(path.join(state, "folders")))
      for (const name of ["ledger", "store.db", "store.db-wal", "store.db-shm", "store.db-journal"])
        add(path.join(state, "folders", slug, name), "ledger");
  } catch {
    // An unreadable state dir: the files read so far.
  }
  return seen;
};

/** A second name for a guarded file: a regular file with more links whose inode a guarded file has. */
const hardLinked = (
  file: string,
  state: string,
  configs: string[],
  inodes: { map?: Map<string, Registry> },
): Registry | undefined => {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink < 2 || !stat.ino) return undefined;
    inodes.map ??= guardedInodes(state, configs);
    return inodes.map.get(`${stat.dev}:${stat.ino}`);
  } catch {
    return undefined;
  }
};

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

/** Whether `child` is `parent` or under it. */
const below = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * The guarded path `source` is or holds, so a link to it reaches one, or null: a repository
 * ledger it or its `.git` holds, the ledger of the repository `cwd` is in, the state dir, a
 * folder ledger (`<state>/folders[/<slug>]`) or a config dir.
 */
const guardedIn = (
  cwd: string,
  source: string,
  state: string,
  configs: string[],
): string | null => {
  const real = canonical(source);
  const holds = (file: string) => below(real, canonical(file));
  const inState = path.relative(canonical(state), real).split(path.sep);
  const own = ledgerPath(cwd);
  const ownDir = own.ok && existsSync(own.value) ? path.dirname(own.value) : null;
  return (
    ["ledger", "workit/ledger", ".git/workit/ledger"]
      .map((rel) => path.join(real, rel))
      .find((dir) => existsSync(dir) && inRepoLedger(dir)) ??
    (ownDir && holds(ownDir) ? ownDir : null) ??
    (holds(state) ? state : null) ??
    (below(canonical(state), real) && inState[0] === "folders" && inState.length <= 2
      ? real
      : null) ??
    configs.find(holds) ??
    null
  );
};

/**
 * The ledger removing or moving `source` takes with it (#984), or null: it is a `.git` dir or a
 * `.git/workit` (not under a temp or scratch dir, `temp`: there only a ledger it really holds
 * counts, #1185), holds the ledger dir of the repository `cwd` is in (made yet or not), or holds
 * a guarded path (guardedIn).
 */
const removesLedger = (
  cwd: string,
  source: string,
  state: string,
  configs: string[],
  temp = false,
): string | null => {
  const real = canonical(source);
  if (!temp && /(?:^|[\\/])\.git(?:[\\/]workit)?$/i.test(real))
    return path.join(real, /workit$/i.test(real) ? "ledger" : "workit/ledger");
  if (inRepoLedger(real)) return real;
  const own = ledgerPath(cwd);
  if (own.ok) {
    const ledger = canonical(path.dirname(own.value));
    if (below(real, ledger)) return ledger;
  }
  return guardedIn(cwd, source, state, configs);
};

/**
 * What a removal marker carries: the verb, the operand as written and, for a `find` that
 * deletes, its root as written and its tests.
 */
type Removal = {
  verb: "removes" | "moves";
  written: string;
  find?: { root: string; tests: Array<[string, string]> };
};

/** The removal a marker carries; null for one Workit cannot read. */
const removalOf = (marker: string): Removal | null => {
  try {
    return JSON.parse(decodeURIComponent(marker.slice(REMOVED_SOURCE.length + 1)));
  } catch {
    return null;
  }
};

/**
 * Whether a `find` that deletes from `root` (resolved) reaches a ledger: the ledger dir of the
 * repository `cwd` is in, or one under `root` (`.git/workit/ledger`), when `root` is in or above
 * it and some entry from `root` down to the ledger's files matches one of its tests (any of them:
 * `-o` and `!` are not read), or it has none: the ledger it reaches, or null.
 */
const findReachesLedger = (
  cwd: string,
  root: string,
  find: { root: string; tests: Array<[string, string]> },
): string | null => {
  const real = canonical(root);
  const own = ledgerPath(cwd);
  const ledgers = [
    ...(own.ok ? [canonical(path.dirname(own.value))] : []),
    ...[".git/workit/ledger", "workit/ledger", "ledger"]
      .map((rel) => path.join(real, rel))
      .filter((dir) => existsSync(dir) && inRepoLedger(dir)),
  ];
  // `-iname`, `-ipath`, `-iregex` (a kind ending in `i`) match without case.
  const patterns = find.tests.map(([kind, pattern]) => {
    const fold = kind.endsWith("i");
    const glob = globPattern(pattern, true);
    let test = /(?:)/;
    try {
      test = kind.startsWith("regex")
        ? new RegExp(`^${pattern}$`, fold ? "i" : "")
        : glob
          ? new RegExp(glob.source, fold ? "iu" : "u")
          : test;
    } catch {
      // A test Workit cannot read matches every entry.
    }
    return { kind, test };
  });
  const matches = (entry: string) =>
    patterns.length === 0 ||
    patterns.some(({ kind, test }) =>
      test.test(
        kind.startsWith("name")
          ? path.basename(entry)
          : path.join(find.root, path.relative(real, entry)).replaceAll("\\", "/"),
      ),
    );
  for (const ledger of ledgers) {
    if (!existsSync(ledger) || (!below(real, ledger) && !below(ledger, real))) continue;
    // The dirs from the root down to the ledger, then the ledger's own entries (bounded).
    const entries: string[] = [];
    for (let dir = ledger; below(real, dir) && dir !== real; dir = path.dirname(dir))
      entries.push(dir);
    const walk = (dir: string) => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        if (entries.length > 500) return;
        const file = path.join(dir, item.name);
        entries.push(file);
        if (item.isDirectory()) walk(file);
      }
    };
    try {
      walk(ledger);
    } catch {
      return ledger;
    }
    if (entries.some((entry) => below(real, entry) && matches(entry))) return ledger;
  }
  return null;
};

/** A removal the ledger guard refuses: the path it resolves to and the guarded path it holds. */
type Refused = Removal & { gone: string; holds: string; unset?: string[] };

/**
 * The first of `targets` an agent tool call writes into a guarded registry, with it.
 * `temp`: whether a removed path is a temp or host scratch one (tempRemovals).
 */
export const registryTarget = (
  cwd: string,
  targets: readonly string[],
  temp: (gone: string) => boolean = () => false,
): { file: string; registry: Denied; removal?: Refused } | null => {
  const state = resolveStateDir();
  const configs = configDirs();
  const inodes = {};
  for (const target of targets) {
    const file = homeExpanded(target);
    if (path.basename(file).startsWith(REMOVED_SOURCE)) {
      const source = path.dirname(path.resolve(cwd, file));
      const removal = removalOf(path.basename(file));
      // A marker Workit cannot read counts as reaching the ledger, unchecked.
      if (!removal)
        return {
          file: path.join(source, REMOVED_SOURCE),
          registry: "removes",
          removal: { verb: "removes", written: source, gone: source, holds: "the Workit ledger" },
        };
      // A glob is expanded as the shell would before the command runs (`.git/w*`, `.[!.]*`).
      for (const gone of expandGlob(source)) {
        const holds = removal.find
          ? findReachesLedger(cwd, gone, removal.find)
          : removesLedger(cwd, gone, state, configs, temp(gone));
        if (holds)
          return {
            file: path.join(source, REMOVED_SOURCE),
            registry: "removes",
            removal: { ...removal, gone, holds },
          };
      }
      continue;
    }
    if (path.basename(file) === LINK_SOURCE) {
      const source = path.dirname(path.resolve(cwd, file));
      const reached =
        registryTarget(cwd, [source])?.registry ??
        (guardedIn(cwd, source, state, configs) ? "holds" : null);
      if (reached) return { file: target, registry: reached };
      continue;
    }
    if (realPath(path.resolve(cwd, file)) === null) return { file: target, registry: "link" };
    const glob = globbed(cwd, file, state, configs)[0];
    const viaGlob = glob === undefined ? null : registryTarget(cwd, [glob]);
    if (viaGlob) return { file: target, registry: viaGlob.registry };
    const registry =
      hardLinked(path.resolve(cwd, file), state, configs, inodes) ??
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
  // DIR_TARGET: a mutating git or an unknown edit run in the dir itself.
  return (
    parts?.length === 1 && ["", ...CONFIG_FILES, DIR_TARGET, UNRESOLVED_TARGET].includes(parts[0])
  );
};

/**
 * On Windows, `command` with each word that holds a `\` spelled with `/`
 * (which Windows reads the same), so the POSIX analysis keeps its separators;
 * null elsewhere or with no `\`.
 */
export const windowsSlashed = (
  command: string,
  platform: NodeJS.Platform = process.platform,
): string | null =>
  platform === "win32" && command.includes("\\")
    ? command.replace(/[^\s'"|;&<>()]*\\[^\s'"|;&<>()]*/g, (word) => word.replaceAll("\\", "/"))
    : null;

/**
 * A POSIX shell drops an unquoted `\` before the analysis sees the words, so
 * `> C:\state\issued\x` loses its separators. On Windows, a command that
 * spells out a registry path is judged with its backslashes turned into
 * slashes: denied when that path is in a write position or the targets are
 * unknown, so a copy out of it passes.
 */
export const unquotedWindowsRegistry = (
  command: string,
  platform: NodeJS.Platform = process.platform,
): Registry | null => {
  if (platform !== "win32" || !command.includes("\\")) return null;
  const flat = (value: string) => value.replaceAll("\\", "/").toLowerCase();
  const text = flat(command);
  const state = flat(resolveStateDir());
  const configs = configDirs().map(flat);
  // The verdict store, a repository ledger, or a non-git folder's ledger.
  const folders = `${state}/folders/`;
  const ledger = (at: string, named = false) =>
    at.includes(`${state}/verdicts`) ||
    at.includes(`${state}/agent-stamps`) ||
    at.includes(`${state}/workit.db`) ||
    at.includes(`${state}/threads.db`) ||
    at.includes(`${state}/index.db`) ||
    at.includes(`${state}/hook-denials.spool`) ||
    (named
      ? inRepoLedger(at)
      : /\/workit\/(?:ledger|store\.db(?:-wal|-shm|-journal)?)(?:[/\s'"]|$)/.test(at)) ||
    at
      .split(folders)
      .slice(1)
      .some((rest) =>
        /^[^/\s]+\/(?:ledger|store\.db(?:-wal|-shm|-journal)?)(?:[/\s'"]|$)/.test(rest),
      );
  // Each registry the text names; a write to any of them counts.
  const present = (["issued", "approvals", "ledger", "grants"] as const).filter((kind) =>
    kind === "ledger"
      ? ledger(text)
      : kind === "grants"
        ? configs.some((dir) => text.includes(dir))
        : text.includes(`${state}/${kind}`),
  );
  if (!present.length) return null;
  const spans = windowsSlashed(command, platform) ?? command;
  const writes = shellWrites(spans);
  if (!writes.writes) return null;
  // A relative target lands in the dir a `cd` or `pushd` moved to.
  const moved = [
    "",
    ...[...spans.matchAll(/(?:^|[;&|(]\s*)(?:cd|pushd|chdir)\s+([^\s;&|)]+)/g)].map(
      (match) => `${match[1]}/`,
    ),
  ];
  const named = (registry: Registry, target: string) =>
    moved.some((dir) => {
      const at = flat(/^(?:[a-z]:)?\//i.test(target) ? target : dir + target).replace(
        /\/\.?\//g,
        "/",
      );
      return registry === "grants"
        ? configs.some((cfg) =>
            [cfg, `${cfg}/`, ...CONFIG_FILES.map((name) => `${cfg}/${name}`)].includes(at),
          )
        : registry === "ledger"
          ? ledger(at, true)
          : at.includes(`${state}/${registry}`);
    });
  return (
    present.find(
      (registry) =>
        writes.targets === null || writes.targets.some((target) => named(registry, target)),
    ) ?? null
  );
};

const ledgerUnblock = (verb: Removal["verb"]) =>
  `Never ${verb.slice(0, -1)} \`.git\`, \`.git/workit\` or a dir that holds a Workit ledger: the ledger keeps the session's verdicts and pins. ${verb === "moves" ? "Move the files you made by name, or ask the user to move the repository" : "Remove the files you made by name"}.`;

/** The ledger guard's refusal of a removal or move: the path as resolved and as written, and the ledger it holds. */
const removalDeny = ({ verb, written, gone, holds, unset = [] }: Refused): HookDecision => {
  const unblock = ledgerUnblock(verb);
  // `$S/` with S unset or empty resolves to `/`: say so, or the refusal reads as about `/` itself.
  const what = unset.length
    ? `\`${written}\`, and ${unset.map((word) => `\`${word}\``).join(", ")} is unset or empty here, so it resolves to ${gone}`
    : `${gone}${/[$`]/.test(written) ? ` (\`${written}\`)` : ""}`;
  return {
    kind: "deny",
    reason: `workit ledger guard: this command ${verb} ${what}, which is or holds ${holds}.${unset.length ? " Name the path literally." : ""} ${unblock}`,
    unblock,
  };
};

/**
 * Whether a removed path is a temp or host scratch path by effectsOf too: it removes the same
 * real path and classifies it so. Both readings must agree before the `.git` name rule is
 * dropped for it (#1185).
 */
const tempRemovals =
  (effects: () => Effects) =>
  (gone: string): boolean =>
    effects().removes.some(
      ({ abs, cause }) =>
        abs !== null &&
        (cause === "tmp" || cause === "scratch") &&
        canonical(abs) === canonical(gone),
    );

/** The ledger guard's verdict on one shell command: the registry it reaches, read by both analyses. */
export const ledgerVerdict = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
): ReturnType<typeof registryTarget> => {
  let read: Effects | undefined;
  const effects = () => (read ??= effectsOf(command, { cwd, env: process.env, dialect }));
  const temp = tempRemovals(effects);
  // An unquoted `C:\…` path loses its `\` to the POSIX analysis: judged again with `/`.
  const slashed = dialect === "posix" ? windowsSlashed(command) : null;
  const forged =
    registryTarget(cwd, shellMutationTargets(cwd, command, dialect, "registry"), temp) ??
    (slashed === null
      ? null
      : registryTarget(cwd, shellMutationTargets(cwd, slashed, dialect, "registry")));
  if (forged?.removal)
    forged.removal.unset = effects()
      .unresolved.filter(
        ({ kind, word }) => kind === "var-unset" && forged.removal!.written.includes(word),
      )
      .map(({ word }) => word);
  return forged;
};

const LINK_UNBLOCK =
  "Never link or bind-mount Workit's state, config or ledgers: a write through the link would land in them. Read the file in place.";

const REGISTRY_DENY: Record<Denied, { label: string; what: string; unblock: string }> = {
  link: {
    label: "registry guard",
    what: "a symlink chain Workit could not resolve (over 40 links), which may reach a guarded path",
    unblock: "Write to the file's real path.",
  },
  removes: {
    label: "ledger guard",
    what: "a Workit ledger",
    unblock: ledgerUnblock("removes"),
  },
  holds: {
    label: "registry guard",
    what: "Workit's state, its config or a repository ledger",
    unblock: LINK_UNBLOCK,
  },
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

const registryDeny = ({
  file,
  registry,
  removal,
}: {
  file: string;
  registry: Denied;
  removal?: Refused;
}): HookDecision => {
  if (removal) return removalDeny(removal);
  const { label, what, unblock } = REGISTRY_DENY[registry];
  if (path.basename(file) === LINK_SOURCE)
    return {
      kind: "deny",
      reason: `workit ${label}: this command links or mounts ${path.dirname(file)}, which is or holds ${what}. ${LINK_UNBLOCK}`,
      unblock: LINK_UNBLOCK,
    };
  if (path.basename(file) === UNRESOLVED_TARGET)
    return {
      kind: "deny",
      reason: `workit ${label}: Workit could not resolve the file this command's script writes, which it builds from a path under ${what}. ${unblock}`,
      unblock,
    };
  // A placeholder (`<dir>/.workit-live-target`) names the dir it stands in.
  const named = path.basename(file).startsWith(".workit-") ? path.dirname(file) : file;
  return {
    kind: "deny",
    reason: `workit ${label}: ${named} is under ${what}. ${unblock}`,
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
 * The write gates on one shell command: the live-session guard on its writes
 * and mutating git commands in the directories they run in, then the
 * before-write gate on its writes. A command that is only
 * `WORKIT_LIVE_SESSION=override <command>` skips the guard and leaves a
 * ledger row. An allowed mutation refreshes the owner's marker. A script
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
  try {
    const windows = unquotedWindowsRegistry(command);
    const forged =
      ledgerVerdict(cwd, command, dialect) ??
      (windows ? { file: `the ${windows} registry`, registry: windows } : null);
    if (forged) return registryDeny(forged);
  } catch (error) {
    if (error instanceof ScriptDepthError) throw error;
    // The registry check is never dropped: a command it could not analyse that
    // names a guarded path is denied.
    const text = command.replaceAll("\\", "/").replace(/['"]/g, "").toLowerCase();
    if (
      /issued|approvals|workspaces\.json|\.config\/workit|state\/workit/.test(text) ||
      [resolveStateDir(), ...configDirs()].some((dir) =>
        text.includes(dir.replaceAll("\\", "/").toLowerCase()),
      )
    ) {
      const { unblock } = REGISTRY_DENY.grants;
      return {
        kind: "deny",
        reason: `workit registry guard: Workit could not analyse this command, which names a guarded path; split it into plain commands. ${unblock}`,
        unblock,
      };
    }
  }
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
