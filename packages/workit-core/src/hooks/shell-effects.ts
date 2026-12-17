// One shell-effects resolver for the hook guards (#1204): what a shell
// command removes, writes and reads, which git it runs under which config,
// which simple commands it runs past their wrappers, and what it leaves
// unknown. In-chain assignments, `for` lists, `cd`/`pushd`/`popd`, `( … )`
// groups, wrappers (one table, shell-wrappers.ts), `bash -c`, `eval`,
// `flock … -c`, `xargs`, `find -exec` and command substitutions are resolved
// once, here. Facts only: whether one allows or denies is each guard's policy.
// Pure apart from realpath/exists through an injectable `fs`.
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CD,
  cdTarget,
  cmdScript,
  commandName,
  EVALS,
  findCommands,
  gitInvocation,
  HOOKED,
  parallelCommands,
  POPD,
  powershellScript,
  POWERSHELLS,
  PUSHD,
  scriptCommand,
  shellScript,
  SHELLS,
  stdinOf,
  xargsCommands,
} from "./raw-git";
import { MAX_SCRIPT_DEPTH, unwrap } from "./shell-wrappers";
import { segmentsOf, ShellAnalysisError, type Segment, type ShellDialect } from "./shell-words";

export type Dialect = ShellDialect;

/** The filesystem calls effectsOf makes; injectable so tests need no temp dirs. */
export type EffectsFs = {
  realpath: (file: string) => string;
  exists: (file: string) => boolean;
};

export type EffectsEnv = {
  /** The hook's cwd, absolute. */
  cwd: string;
  /** HOME, TMPDIR and PWD; a `$X` the command never assigns is looked up here. */
  env: NodeJS.ProcessEnv;
  dialect: ShellDialect;
  /** The host session's scratchpad dirs, resolved by the caller. */
  scratchDirs?: readonly string[];
  fs?: EffectsFs;
};

/** A path as the command spells it, resolved once. */
export type PathEffect = {
  raw: string;
  /** Absolute; null when it cannot be known (an `unresolved` entry says why). A glob keeps its pattern. */
  abs: string | null;
  /** Where it points, by real path containment: a classification, not a permission. */
  cause?: "dev-null" | "scratch" | "tmp";
  /** Index of the top-level segment it comes from. */
  segment: number;
};

export type Unresolved = {
  kind:
    | "var-unset"
    | "var-opaque"
    | "cd-unknown"
    | "glob"
    | "substitution"
    | "depth"
    | "opaque-wrapper"
    /** A link before a `..` that cannot be read: where the `..` lands is unknown. */
    | "link";
  word: string;
  segment: number;
};

export type ConfigOverride = {
  /** Section and name in lower case (`core.hookspath`), a subsection as written. */
  key: string;
  /** Null: unset, or a value Workit cannot read. */
  value: string | null;
  via: "-c" | "--config-env" | "GIT_CONFIG_KEY" | "GIT_CONFIG_PARAMETERS" | "config-write";
  scope?: "local" | "global" | "system";
};

export type GitEffect = {
  /** Where it runs after `cd` and `-C`; null when unknown. */
  dir: string | null;
  /** The words after git's global options, wrappers stripped. */
  argv: string[];
  sub: string | null;
  configOverrides: ConfigOverride[];
  /** `GIT_*` assignments it runs under (prefix or exported in the chain). */
  env: Record<string, string>;
  /** Its verb runs git hooks (commit, merge, push, cherry-pick, revert, am, pull, rebase). */
  runsHooks: boolean;
};

/** One simple command after wrappers and assignments. */
export type CommandFacts = {
  name: string;
  argv: string[];
  heavyOf?: string;
  /** Assignments it runs under (`A=1 cmd`, `env -i A=1 cmd`). */
  env?: Record<string, string>;
  /** The wrappers it was found inside, outermost first (`flock`, `timeout`, `bash`). */
  wrappers?: string[];
};

export type SelfMatch = { tool: "pgrep" | "pkill"; pattern: string; matchesOwnShell: boolean };

export type Effects = {
  removes: PathEffect[];
  writes: PathEffect[];
  reads: PathEffect[];
  git: GitEffect[];
  commands: CommandFacts[];
  /** The commands that do work (output filters and printing builtins left out); `chain` when more than one. */
  heavy: { lines: CommandFacts[]; chain: boolean };
  selfMatch: SelfMatch[];
  unresolved: Unresolved[];
  /** The tokenizer could not analyze the command: every other field is empty. */
  opaque: boolean;
};

/** A variable the chain assigned: its values (a `for` list gives several), null when it may hold anything. */
type Var = { values: string[] | null; exported: boolean };

type Scope = {
  /** Absolute; null once a `cd` went somewhere unknown. */
  dir: string | null;
  stack: Array<string | null>;
  vars: Map<string, Var>;
  /** An `eval`, `source` or `case` ran: no assignment is trusted after it. */
  untrusted: boolean;
  /** A `cd` after `&&` set `dir` (this target): it holds only until that `&&` chain ends. */
  chained?: string;
};

/** Whether a `cd` surely runs (`yes`), runs only while its `&&` chain holds (`chain`), or may not (`no`). */
type Certainty = "yes" | "chain" | "no";

/** One word expands to at most this many texts. */
const MAX_EXPANSIONS = 16;
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/;
const DECLARATIONS = new Set(["export", "local", "declare", "readonly", "typeset"]);
const OPENS = new Set(["if", "for", "while", "until", "case", "{"]);
const CLOSES = new Set(["fi", "done", "esac", "}"]);
/** Compound keywords read past before a command (`case` and `for` are read apart). */
const COMPOUND = new Set([
  "if",
  "while",
  "until",
  "{",
  "fi",
  "done",
  "}",
  "esac",
  "then",
  "else",
  "elif",
  "do",
  "!",
]);
const REBINDS_ANY = new Set(["source", ".", "eval", "trap", "alias", "case", "select"]);
const BINDERS = new Set(["read", "mapfile", "readarray", "getopts", "unset", "let"]);
/** Environment read as a known value; any other unassigned `$X` is a fact, not followed. */
const AMBIENT = new Set(["HOME", "TMPDIR", "PWD"]);
const REFERENCE = /\$\{(#?)(\w+|[@*#?$!-])([^}]*)\}|\$env:(\w+)|\$(\w+|[@*#?$!-])/gi;
/** Positional and special parameters (`$1`, `$@`, `$$`, `$?`…): never known before the command runs. */
const SPECIAL = /^(?:\d+|[@*#?$!-])$/;
/** `$PWD`, `$(pwd)`, `$(git rev-parse --show-toplevel)` at the start of a word: the shell's directory. */
const HERE = /^(?:\$\(\s*pwd\s*\)|`pwd`|\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\))(?=$|[\\/])/;
/** Commands that only shape or print output: not work a heavy policy weighs. */
const FILTERS = new Set(["tail", "head", "grep", "tee", "wc", "sort", "uniq", "less", "cat"]);
const PRINTERS = new Set(["echo", "printf", "true", "false", ":", "sleep", "test", "[", "pgrep"]);

const REMOVERS = /^(?:rm|rmdir|rd|unlink|shred|remove-item|ri|del|erase)$/;
const READERS = new Set(["cat", "head", "tail", "less", "more", "wc", "source", "."]);
/** Per verb, the options whose value is the next word. */
const VALUES: Record<string, string[]> = {
  mkdir: ["-m", "--mode"],
  touch: ["-d", "-r", "-t", "--date", "--reference"],
  cp: ["-S", "--suffix"],
  install: ["-m", "-o", "-g", "-S", "--mode", "--owner", "--group", "--suffix"],
  truncate: ["-s", "-r", "--size", "--reference"],
  head: ["-n", "-c"],
  tail: ["-n", "-c", "-s", "--pid"],
  tee: [],
};
const POWERSHELL_PATH = /^-(?:path|filepath|literalpath)(?::(.+))?$/is;
const POWERSHELL_VALUE =
  /^-(?:itemtype|type|value|target|encoding|name|filter|include|exclude|path|filepath|literalpath|destination)$/i;
const POWERSHELL_VERBS =
  /^(?:remove-item|ri|del|erase|rd|set-content|add-content|out-file|new-item|ni|copy-item|copy|move-item|mi|move)$/;
const PGREP_VALUES = new Set(["-d", "-g", "-G", "-P", "-s", "-t", "-u", "-U", "-F", "--signal"]);

const realFs: EffectsFs = {
  realpath: (file) => nodeFs.realpathSync.native(file),
  exists: (file) => nodeFs.existsSync(file),
};

const below = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

/** Key a git config override by: section and name in lower case, a subsection as written. */
const configKey = (key: string): string => {
  const parts = key.trim().split(".");
  if (parts.length < 2) return key.trim().toLowerCase();
  return [parts[0].toLowerCase(), ...parts.slice(1, -1), parts.at(-1)!.toLowerCase()].join(".");
};

/** git config options that read, list or edit: nothing is set from the command line. */
const CONFIG_READS =
  /^(?:--get\S*|-l|--list|--remove-section|--rename-section|-e|--edit|--show-\S+|--name-only|get|list|edit)$/;
const CONFIG_VALUES = /^(?:--file|-f|--blob|--type|--default|--comment|--value)$/;

/** What `git config …` (its args from `config`) writes: a key set, or unset (value null). */
const configWrite = (args: readonly string[]): ConfigOverride | null => {
  if (args.some((arg) => CONFIG_READS.test(arg))) return null;
  let scope: ConfigOverride["scope"] = "local";
  let unset = false;
  const positionals: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--global" || arg === "--system" || arg === "--local")
      scope = arg.slice(2) as ConfigOverride["scope"];
    else if (arg === "--file" || arg === "-f" || arg.startsWith("--file=")) scope = undefined;
    else if (arg.startsWith("--unset")) unset = true;
    else if (CONFIG_VALUES.test(arg)) index++;
    else if (!arg.startsWith("-")) positionals.push(arg);
  }
  if (positionals[0] === "unset") [unset, positionals[0]] = [true, positionals.splice(0, 1)[0]];
  const [key, value] =
    positionals[0] === "set" || positionals[0] === "unset" ? positionals.slice(1) : positionals;
  if (!key?.includes(".") || (!unset && value === undefined)) return null;
  return {
    key: configKey(key),
    value: unset ? null : (value ?? null),
    via: "config-write",
    ...(scope ? { scope } : {}),
  };
};

/** `GIT_CONFIG_PARAMETERS`: `'k'='v'` or `'k=v'` items. */
const configParameters = (text: string): ConfigOverride[] =>
  [...text.matchAll(/'([^']*)'(?:='([^']*)')?/g)].map((match) => {
    const [key, inline] = match[2] === undefined ? match[1].split(/=(.*)/s) : [match[1], match[2]];
    return { key: configKey(key), value: inline ?? null, via: "GIT_CONFIG_PARAMETERS" };
  });

class Walk {
  readonly effects: Effects = {
    removes: [],
    writes: [],
    reads: [],
    git: [],
    commands: [],
    heavy: { lines: [], chain: false },
    selfMatch: [],
    unresolved: [],
    opaque: false,
  };
  private readonly fs: EffectsFs;
  // Resolved on the first path that needs a cause, not per call: most commands
  // name no path, and three realpaths per call made the corpus test time out on
  // macOS, where /tmp is a link (#1231).
  private tmpDirs: string[] | null = null;
  private scratchDirs: string[] | null = null;

  constructor(
    private readonly command: string,
    private readonly ctx: EffectsEnv,
  ) {
    this.fs = ctx.fs ?? realFs;
  }

  private get tmp(): string[] {
    if (this.tmpDirs === null) {
      const temp = [os.tmpdir(), this.ctx.env.TMPDIR, "/tmp"].filter(
        (dir): dir is string => !!dir && path.isAbsolute(dir),
      );
      this.tmpDirs = [...new Set(temp.map((dir) => this.real(dir)))];
    }
    return this.tmpDirs;
  }

  private get scratch(): string[] {
    this.scratchDirs ??= (this.ctx.scratchDirs ?? [])
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => this.real(dir));
    return this.scratchDirs;
  }

  /** The real path of `file`: its deepest existing ancestor resolved, the rest appended. */
  private real(file: string): string {
    let head = path.resolve(file);
    const tail: string[] = [];
    for (;;) {
      try {
        if (this.fs.exists(head)) return path.join(this.fs.realpath(head), ...tail);
      } catch {
        return path.resolve(file);
      }
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(file);
      tail.unshift(path.basename(head));
      head = parent;
    }
  }

  /**
   * `file` from `base` as the kernel resolves it: a `..` steps out of the real
   * directory a link points to, not out of the link's parent. Null when a
   * link before a `..` cannot be read.
   */
  private physical(base: string, file: string): string | null {
    const joined = path.isAbsolute(file) ? file : `${base}${path.sep}${file}`;
    const parts = joined.slice(path.parse(joined).root.length).split(/[\\/]+/);
    if (!parts.includes("..")) return path.resolve(joined);
    let current = path.parse(path.resolve(joined)).root;
    let real = true;
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        current = path.dirname(current);
        continue;
      }
      current = path.join(current, part);
      // Past a missing part nothing exists, so no link lies further on: the rest is lexical.
      if (!real) continue;
      try {
        if (this.fs.exists(current)) current = this.fs.realpath(current);
        else real = false;
      } catch {
        return null;
      }
    }
    return current;
  }

  /** How surely the segment being visited runs, for a `cd` in it, and whether `&&` follows it. */
  private certainty: Certainty = "yes";
  private andAfter = false;

  private exists(file: string): boolean {
    try {
      return this.fs.exists(file);
    } catch {
      return false;
    }
  }

  /** Set while an assignment's value is tried: its unknowns are noted where it is used. */
  private silent = false;

  private note(kind: Unresolved["kind"], word: string, segment: number) {
    if (this.silent) return;
    if (
      !this.effects.unresolved.some(
        (item) => item.kind === kind && item.word === word && item.segment === segment,
      )
    )
      this.effects.unresolved.push({ kind, word, segment });
  }

  private cause(abs: string): PathEffect["cause"] {
    if (abs === "/dev/null") return "dev-null";
    const real = this.real(abs);
    if (this.scratch.some((dir) => below(dir, real))) return "scratch";
    if (this.tmp.some((dir) => below(dir, real))) return "tmp";
    return undefined;
  }

  /**
   * Every text `word` expands to, or null when a part of it cannot be known
   * (the reason is noted). `live`: the shell expands it (not single-quoted).
   */
  private expand(
    word: string,
    live: boolean,
    scope: Scope,
    segment: number,
    dialect: ShellDialect,
  ): string[] | null {
    let text = word;
    if (!live) return [text];
    if (HERE.test(text)) {
      if (scope.dir === null) return (this.note("cd-unknown", word, segment), null);
      text = scope.dir + text.replace(HERE, "");
    }
    if (/\$\(|`|<\(/.test(text)) return (this.note("substitution", word, segment), null);
    let results = [""];
    let last = 0;
    for (const match of text.matchAll(REFERENCE)) {
      const name = match[2] ?? match[4] ?? match[5];
      const operator = match[3] ?? "";
      const before = text.slice(last, match.index);
      last = match.index + match[0].length;
      if (dialect === "powershell" && match[5] !== undefined && name.toLowerCase() === "null") {
        results = results.map((result) => result + before + match[0]);
        continue;
      }
      // `${#x}` is a length, `$1`, `$@`, `$$`… are the process's own: neither is known here.
      if (match[1] || SPECIAL.test(name)) return (this.note("var-opaque", match[0], segment), null);
      const values = this.lookup(name, operator, scope, segment, dialect, match[0]);
      if (values === null) return null;
      results = results
        .flatMap((result) => values.map((value) => result + before + value))
        .slice(0, MAX_EXPANSIONS);
    }
    return results.map((result) => result + text.slice(last));
  }

  private lookup(
    name: string,
    operator: string,
    scope: Scope,
    segment: number,
    dialect: ShellDialect,
    written: string,
  ): string[] | null {
    if (dialect === "powershell" && scope.vars.has(written.slice(1).toLowerCase()))
      return (this.note("var-opaque", written, segment), null);
    const assigned = dialect === "posix" ? scope.vars.get(name) : undefined;
    const fallback = /^:?[-=](.*)$/s.exec(operator)?.[1];
    if (operator && fallback === undefined)
      return (this.note("var-opaque", written, segment), null);
    if (assigned) {
      if (assigned.values === null || scope.untrusted)
        return (this.note("var-opaque", written, segment), null);
      return assigned.values.flatMap((value) =>
        value === "" && fallback !== undefined
          ? (this.expand(fallback, true, scope, segment, dialect) ?? [])
          : [value],
      );
    }
    if (name === "PWD" && dialect === "posix") {
      if (scope.dir === null) return (this.note("cd-unknown", written, segment), null);
      return [scope.dir];
    }
    const ambient = this.ctx.env[name] ?? this.ctx.env[name.toUpperCase()];
    if (ambient !== undefined && ambient !== "") {
      if (AMBIENT.has(name.toUpperCase()) && !scope.untrusted) return [ambient];
      return (this.note("var-opaque", written, segment), null);
    }
    if (fallback !== undefined) return this.expand(fallback, true, scope, segment, dialect);
    return (this.note("var-unset", written, segment), null);
  }

  /** The paths one word names, resolved against the scope's directory. */
  private paths(
    raw: string,
    live: boolean,
    scope: Scope,
    segment: number,
    dialect: ShellDialect,
    logical = false,
  ): PathEffect[] {
    if (/^(?:\$null|nul)$/i.test(raw) && dialect === "powershell")
      return [{ raw, abs: "/dev/null", cause: "dev-null", segment }];
    const texts = this.expand(raw, live, scope, segment, dialect);
    if (texts === null) return [{ raw, abs: null, segment }];
    return texts.map((text) => {
      let file = dialect === "powershell" && path.sep === "/" ? text.replaceAll("\\", "/") : text;
      if (live && (file === "~" || file.startsWith("~/"))) {
        const home = this.ctx.env.HOME;
        if (!home) {
          this.note("var-unset", "$HOME", segment);
          return { raw, abs: null, segment };
        }
        file = home + file.slice(1);
      }
      if (live && /[*?[]/.test(file)) this.note("glob", raw, segment);
      if (!path.isAbsolute(file) && scope.dir === null) {
        this.note("cd-unknown", raw, segment);
        return { raw, abs: null, segment };
      }
      if (file === "/dev/null") return { raw, abs: file, cause: "dev-null", segment };
      const base = scope.dir ?? this.ctx.cwd;
      const abs = logical ? path.resolve(base, file) : this.physical(base, file);
      if (abs === null) {
        this.note("link", raw, segment);
        return { raw, abs: null, segment };
      }
      const cause = this.cause(abs);
      return { raw, abs, ...(cause ? { cause } : {}), segment };
    });
  }

  /** Walk one script; `at` is the top-level segment it runs in (undefined: it is the top level). */
  script(command: string, dialect: ShellDialect, depth: number, scope: Scope, at?: number) {
    const segments = segmentsOf(command, dialect, { spans: true });
    if (segments[0]?.unanalyzable) {
      if (at === undefined) throw new ShellAnalysisError(segments[0].unanalyzable);
      return this.note("depth", command, at);
    }
    const groups: Array<{
      dir: string | null;
      stack: Array<string | null>;
      vars: Map<string, Var>;
    }> = [];
    let nesting = 0;
    let before = "";
    for (const [index, segment] of segments.entries()) {
      const place = at ?? index;
      if (scope.chained !== undefined && !segment.group && before !== "&&") {
        this.note("cd-unknown", scope.chained, place);
        [scope.dir, scope.chained] = [null, undefined];
      }
      if (segment.group === "open") {
        groups.push({ dir: scope.dir, stack: [...scope.stack], vars: new Map(scope.vars) });
        continue;
      }
      if (segment.group === "close") {
        const saved = groups.pop();
        if (saved) [scope.dir, scope.stack, scope.vars] = [saved.dir, saved.stack, saved.vars];
        scope.chained = undefined;
        continue;
      }
      const after = this.separator(command, segment, segments.slice(index + 1));
      const opening = before;
      before = after;
      const live = this.liveness(segment, dialect);
      let words = segment.words;
      let alive = live;
      // Compound keywords before the command: what follows an opener runs maybe, or more than once.
      while (words.length && COMPOUND.has(words[0])) {
        if (CLOSES.has(words[0])) nesting = Math.max(0, nesting - 1);
        else if (OPENS.has(words[0])) nesting++;
        [words, alive] = [words.slice(1), alive.slice(1)];
      }
      const maybe =
        segment.conditional === true ||
        after === "||" ||
        after === "|" ||
        after === "&" ||
        nesting > 0;
      if (words[0] === "for" && words[2] === "in" && /^\w+$/.test(words[1] ?? "")) {
        const lists = words
          .slice(3)
          .map((word, item) => this.expand(word, alive[item + 3], scope, place, dialect));
        const known = !maybe && lists.every((list) => list !== null);
        const values = known ? lists.flatMap((list) => list ?? []).slice(0, MAX_EXPANSIONS) : null;
        scope.vars.set(words[1], { values, exported: false });
        nesting++;
        continue;
      }
      if (words[0] === "case") nesting++;
      // A substitution runs first, in a subshell that sees every variable; it is listed after its command.
      const commands = this.effects.commands;
      this.effects.commands = [];
      for (const sub of segment.subs ?? []) this.nested(sub, "posix", depth, scope, place, false);
      const subs = this.effects.commands;
      this.effects.commands = commands;
      // PowerShell `$p = 'x'`, `$env:X='x'`: the variable is set, to a value not followed here.
      const set = dialect === "powershell" ? /^\$([\w:]+)\s*(=)?/.exec(words[0] ?? "") : null;
      if (set && (set[2] || words[1] === "="))
        scope.vars.set(set[1].toLowerCase(), { values: null, exported: false });
      const bare = set !== null && (set[2] !== undefined ? words.length === 1 : words.length <= 3);
      if (!bare && !this.assigns(words, alive, scope, place, dialect, maybe)) {
        const stdin = stdinOf(segment, segments[index - 1]);
        const piped = segment.pipe === true || segments[index - 1]?.pipe === true;
        this.redirects(segment, scope, place, dialect);
        this.certainty =
          nesting > 0 || after === "||" || after === "|" || after === "&" || piped
            ? "no"
            : segment.conditional
              ? opening === "&&"
                ? "chain"
                : "no"
              : "yes";
        this.andAfter = after === "&&";
        this.visit(words, alive, stdin, scope, place, depth, dialect, [], piped);
      }
      commands.push(...subs);
    }
  }

  /** Which of a segment's words the shell expands. */
  private liveness(segment: Segment, dialect: ShellDialect): boolean[] {
    if (dialect === "powershell")
      return segment.words.map((word) => word.includes("$") || word.startsWith("~"));
    const expands = new Set(segment.expands ?? []);
    return segment.words.map(
      (word, index) =>
        expands.has(index) || word === "~" || word.startsWith("~/") || /^\w+=~/.test(word),
    );
  }

  /** The operator after a segment: `;`, `&&`, `||`, `|`, `&`, or "" at the end. */
  private separator(command: string, segment: Segment, rest: readonly Segment[]): string {
    const ends = [...(segment.spans ?? []), ...(segment.redirectSpans ?? [])].map(([, end]) => end);
    if (ends.length === 0) return "";
    const next = rest.find((item) => item.spans?.length)?.spans?.[0][0] ?? command.length;
    const between = command.slice(Math.max(...ends), next);
    return /^[\s)(]*(\|\||&&|\||;|&|\n)?/.exec(between)?.[1] ?? "";
  }

  /** A segment that only assigns (`A=x`, `export A=x`): its variables set; false for any other. */
  private assigns(
    words: string[],
    live: boolean[],
    scope: Scope,
    place: number,
    dialect: ShellDialect,
    maybe: boolean,
  ) {
    let at = 0;
    const declared = DECLARATIONS.has(words[0] ?? "");
    if (declared) {
      at = 1;
      while (words[at]?.startsWith("-")) at++;
    }
    const rest = words.slice(at);
    if (rest.length === 0 && !declared) return false;
    if (!rest.every((word) => ASSIGNMENT.test(word) || (declared && /^\w+$/.test(word))))
      return false;
    const flagged = declared && at > 1;
    for (const [offset, word] of rest.entries()) {
      const match = ASSIGNMENT.exec(word);
      if (!match) continue;
      const [, name, append, value] = match;
      this.silent = true;
      const values = this.expand(value, live[at + offset], scope, place, dialect);
      this.silent = false;
      const trusted = !maybe && !append && !flagged && values !== null;
      scope.vars.set(name, {
        values: trusted ? values : null,
        exported: words[0] === "export" || scope.vars.get(name)?.exported === true,
      });
    }
    return true;
  }

  private redirects(segment: Segment, scope: Scope, place: number, dialect: ShellDialect) {
    for (const target of segment.redirects)
      this.effects.writes.push(
        ...this.paths(
          target,
          target.includes("$") || target.startsWith("~"),
          scope,
          place,
          dialect,
        ),
      );
    for (const input of segment.inputs ?? [])
      this.effects.reads.push(...this.paths(input, input.includes("$"), scope, place, dialect));
  }

  private nested(
    script: string | null | undefined,
    dialect: ShellDialect,
    depth: number,
    scope: Scope,
    place: number,
    exportedOnly: boolean,
    env: Record<string, string> = {},
  ) {
    if (!script) return undefined;
    if (depth + 1 > MAX_SCRIPT_DEPTH) {
      this.note("depth", script, place);
      return undefined;
    }
    const vars = new Map<string, Var>();
    for (const [name, value] of scope.vars)
      if (!exportedOnly || value.exported) vars.set(name, value);
    for (const [name, value] of Object.entries(env))
      vars.set(name, { values: [value], exported: true });
    const inner: Scope = { dir: scope.dir, stack: [], vars, untrusted: scope.untrusted };
    this.script(script, dialect, depth + 1, inner, place);
    return inner;
  }

  /** One simple command: its wrappers stripped, then classified or followed into what it runs. */
  private visit(
    input: string[],
    inputLive: boolean[],
    stdin: string | undefined,
    scope: Scope,
    place: number,
    depth: number,
    dialect: ShellDialect,
    outer: string[],
    piped: boolean,
  ) {
    const lead = /^\$[\w:]+$/.test(input[0] ?? "") && input[1] === "=" ? 2 : 0;
    const unwrapped = unwrap(input.slice(lead));
    const from = lead + unwrapped.at;
    const wrappers = [...outer, ...unwrapped.wrappers];
    if (unwrapped.split !== undefined)
      return this.nested(unwrapped.split, "posix", depth, scope, place, false);
    const raw = input.slice(from);
    const live = inputLive.slice(from);
    const name = commandName(raw[0]);
    if (!name) return;
    // An argument is reported as the command sees it; only a path's unknowns are facts.
    this.silent = true;
    const words = raw.map((word, index) => {
      const texts = live[index] ? this.expand(word, true, scope, place, dialect) : [word];
      return texts?.length === 1 ? texts[0] : word;
    });
    this.silent = false;
    const here: Scope =
      unwrapped.chdir === undefined
        ? scope
        : { ...scope, dir: this.moved(scope, unwrapped.chdir, place, dialect) };
    const env = unwrapped.env;
    const facts: CommandFacts = {
      name,
      argv: words,
      ...(Object.keys(env).length ? { env } : {}),
      ...(wrappers.length ? { wrappers } : {}),
    };
    // What runs is decided when the command runs (`$X -rf a`, `eval "$C"`, `bash -c "$(…)"`,
    // `bash x.sh`, `source f`): a fact and the command, never nothing.
    const dynamic = (kind: Unresolved["kind"], word: string) => {
      this.note(kind, word, place);
      this.effects.commands.push(facts);
      this.effects.heavy.lines.push(facts);
    };
    const expanding = (index: number) => live[index] === true && /[$`]/.test(raw[index] ?? "");
    const runner = (
      script: string | null | undefined,
      inner: ShellDialect,
      exportedOnly: boolean,
    ) => {
      const index = script == null ? -1 : raw.indexOf(script, 1);
      if (index > 0 && expanding(index)) dynamic("substitution", raw[index]);
      else this.nested(script, inner, depth, here, place, exportedOnly, env);
    };
    if (expanding(0)) return dynamic("substitution", raw[0]);
    if (name === "-c" || name === "--command") return runner(raw[1], "posix", true);
    if (CD.has(name) || PUSHD.has(name) || POPD.has(name))
      return this.cd(name, raw, live, scope, place, dialect);
    if (EVALS.has(name)) {
      const first = /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(raw[1] ?? "") ? 2 : 1;
      const args = raw.slice(first);
      if (
        args.some((_, index) => expanding(first + index)) ||
        args.some((arg) => /\$\(|`/.test(arg))
      )
        this.unknownAfter(scope, place, name, () => dynamic("substitution", args.join(" ")));
      else {
        const inner = this.nested(args.join(" "), dialect, depth, scope, place, false);
        if (inner) scope.dir = inner.dir;
      }
      scope.untrusted = true;
      return;
    }
    if ((name === "source" || name === ".") && dialect === "posix") {
      const file = raw.slice(1).find((word) => !word.startsWith("-")) ?? name;
      this.unknownAfter(scope, place, name, () =>
        dynamic(file.startsWith("<(") ? "substitution" : "opaque-wrapper", file),
      );
      scope.untrusted = true;
      return;
    }
    if (REBINDS_ANY.has(name)) scope.untrusted = true;
    if (BINDERS.has(name))
      for (const word of raw.slice(1))
        if (/^\w+$/.test(word)) scope.vars.set(word, { values: null, exported: false });
    if (SHELLS.has(name)) {
      const script = shellScript(raw, stdin);
      if (script !== undefined) return runner(script, "posix", true);
      return dynamic("opaque-wrapper", raw.slice(1).find((word) => !word.startsWith("-")) ?? name);
    }
    if (name === "script") return runner(scriptCommand(raw), "posix", true);
    if (POWERSHELLS.has(name)) return runner(powershellScript(raw, stdin), "powershell", true);
    if (name === "cmd") return runner(cmdScript(raw), "powershell", true);
    const lines =
      name === "xargs"
        ? xargsCommands(words, stdin)
        : name === "parallel"
          ? parallelCommands(words)
          : null;
    if (lines) {
      if (stdin === undefined && name === "xargs") this.note("substitution", "xargs", place);
      for (const line of lines.slice(0, MAX_EXPANSIONS))
        this.visit(
          line,
          line.map(() => false),
          undefined,
          here,
          place,
          depth,
          dialect,
          [...wrappers, name],
          false,
        );
      return;
    }
    this.effects.commands.push(facts);
    if (!(piped && FILTERS.has(name)) && !PRINTERS.has(name) && !OPENS.has(name))
      this.effects.heavy.lines.push(facts);
    if (name === "find") return this.find(raw, live, here, place, depth, dialect, wrappers);
    if (name === "git") return this.git(words, here, place, env, stdin);
    if (name === "pgrep" || name === "pkill") return this.selfMatch(name, words);
    this.classify(name, raw, live, here, place, dialect);
  }

  /** Run `record`, then leave the directory unknown: what ran in this shell may have moved it. */
  private unknownAfter(scope: Scope, place: number, word: string, record: () => void) {
    record();
    if (scope.dir !== null) this.note("cd-unknown", word, place);
    [scope.dir, scope.chained] = [null, undefined];
  }

  private moved(scope: Scope, target: string, place: number, dialect: ShellDialect): string | null {
    const [resolved] = this.paths(target, true, scope, place, dialect);
    return resolved?.abs ?? null;
  }

  /**
   * `cd`, `pushd`, `popd`. A shell's `cd` is logical (`cd link/..` is back
   * where it started) unless `-P`. One that may not run (`||`, a pipeline
   * stage, `&`, a loop or conditional body) leaves the directory unknown; one
   * after `&&` holds until its `&&` chain ends.
   */
  private cd(
    name: string,
    raw: string[],
    live: boolean[],
    scope: Scope,
    place: number,
    dialect: ShellDialect,
  ) {
    let certainty = this.certainty;
    let next: string | null;
    if (POPD.has(name)) next = scope.stack.length ? scope.stack.pop()! : null;
    else {
      const target = cdTarget(raw);
      const index = target === null ? -1 : raw.indexOf(target, 1);
      const logical = !raw.slice(1, index < 0 ? undefined : index).includes("-P");
      if (PUSHD.has(name)) scope.stack.push(scope.dir);
      if (target === null) next = PUSHD.has(name) ? null : this.ctx.env.HOME || null;
      else if (target === "-") {
        this.note("cd-unknown", target, place);
        next = null;
      } else
        next =
          this.paths(target, live[index] ?? false, scope, place, dialect, logical)[0]?.abs ?? null;
    }
    // A cd into a directory that is not there fails and the shell stays put: only an `&&` chain after it is sure.
    if (certainty === "yes" && next !== null && !this.exists(next))
      certainty = this.andAfter ? "chain" : "no";
    scope.chained = undefined;
    if (certainty === "no") {
      this.note("cd-unknown", raw.join(" "), place);
      scope.dir = null;
    } else {
      scope.dir = next;
      if (certainty === "chain") scope.chained = raw.join(" ");
    }
  }

  private find(
    raw: string[],
    live: boolean[],
    scope: Scope,
    place: number,
    depth: number,
    dialect: ShellDialect,
    wrappers: string[],
  ) {
    const runs = findCommands(raw).map((line) => line.slice(unwrap(line).at));
    const removes =
      raw.includes("-delete") || runs.some((line) => REMOVERS.test(commandName(line[0])));
    for (const inner of runs) {
      if (inner.includes("{}")) this.note("glob", "{}", place);
      if (SHELLS.has(commandName(inner[0])))
        this.nested(shellScript(inner, undefined), "posix", depth, scope, place, true);
      else if (inner.length) {
        const facts: CommandFacts = {
          name: commandName(inner[0]),
          argv: inner,
          wrappers: [...wrappers, "find"],
        };
        this.effects.commands.push(facts);
        this.effects.heavy.lines.push(facts);
      }
    }
    if (!removes) return;
    const end = raw.findIndex((word, index) => index > 0 && /^[-(!]/.test(word));
    const named = raw.slice(1, end < 0 ? undefined : end);
    const roots = named.length ? named : ["."];
    for (const root of roots)
      this.effects.removes.push(
        ...this.paths(root, live[raw.indexOf(root)] ?? false, scope, place, dialect),
      );
  }

  private git(
    words: string[],
    scope: Scope,
    place: number,
    prefix: Record<string, string>,
    stdin: string | undefined,
  ) {
    const exported = Object.fromEntries(
      [...scope.vars]
        .filter(
          ([name, value]) =>
            value.exported && name.startsWith("GIT_") && value.values?.length === 1,
        )
        .map(([name, value]) => [name, value.values![0]]),
    );
    const env = Object.fromEntries(
      Object.entries({ ...exported, ...prefix }).filter(([name]) => name.startsWith("GIT_")),
    );
    const invocation = gitInvocation(words.slice(1), scope.dir ?? undefined, env, stdin);
    const args = invocation.args;
    const sub = args[0] ?? null;
    const overrides: ConfigOverride[] = [];
    const config = invocation.config ?? [];
    for (let index = 0; index < config.length; index++) {
      const item = config[index];
      const glued = /^--config-env=(.*)$/s.exec(item)?.[1];
      const setting =
        glued ?? (item === "-c" || item === "--config-env" ? config[++index] : undefined);
      if (setting === undefined) continue;
      const [key, value] = setting.split(/=(.*)/s);
      const via = item === "-c" ? "-c" : "--config-env";
      const resolved = via === "-c" ? (value ?? "true") : (prefix[value ?? ""] ?? null);
      overrides.push({ key: configKey(key), value: resolved, via });
    }
    for (const [name, value] of Object.entries(env)) {
      const slot = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
      if (slot !== undefined)
        overrides.push({
          key: configKey(value),
          value: env[`GIT_CONFIG_VALUE_${slot}`] ?? null,
          via: "GIT_CONFIG_KEY",
        });
    }
    if (env.GIT_CONFIG_PARAMETERS) overrides.push(...configParameters(env.GIT_CONFIG_PARAMETERS));
    if (sub === "config") {
      const write = configWrite(args);
      if (write) overrides.push(write);
    }
    const effect: GitEffect = {
      dir: invocation.dir ?? null,
      argv: args,
      sub,
      configOverrides: overrides,
      env,
      runsHooks: sub !== null && HOOKED.has(sub),
    };
    this.effects.git.push(effect);
    const at: Scope = { ...scope, dir: effect.dir };
    if (sub === "clean" && effect.dir !== null)
      this.effects.removes.push({ raw: ".", abs: path.resolve(effect.dir), segment: place });
    if (sub === "rm") {
      const files = args.slice(1).filter((arg) => !arg.startsWith("-"));
      for (const file of files)
        this.effects.removes.push(...this.paths(file, false, at, place, "posix"));
    }
  }

  private selfMatch(tool: "pgrep" | "pkill", words: string[]) {
    let full = false;
    let pattern: string | undefined;
    for (let index = 1; index < words.length; index++) {
      const word = words[index];
      if (word === "--full") full = true;
      else if (/^-[a-zA-Z]+$/.test(word) && !PGREP_VALUES.has(word)) full ||= word.includes("f");
      else if (PGREP_VALUES.has(word)) index++;
      else if (!word.startsWith("-") && pattern === undefined) pattern = word;
    }
    if (!full || pattern === undefined) return;
    let matches: boolean;
    try {
      matches = new RegExp(pattern).test(this.command);
    } catch {
      matches = this.command.includes(pattern);
    }
    this.effects.selfMatch.push({ tool, pattern, matchesOwnShell: matches });
  }

  /** The operands of a verb: past its options and their values. */
  private operands(name: string, raw: string[]): number[] {
    const values = VALUES[name] ?? [];
    const found: number[] = [];
    let ended = false;
    for (let index = 1; index < raw.length; index++) {
      const word = raw[index];
      if (!ended && word === "--") ended = true;
      else if (!ended && word.startsWith("-") && word !== "-") {
        if (values.includes(word)) index++;
      } else found.push(index);
    }
    return found;
  }

  private classify(
    name: string,
    raw: string[],
    live: boolean[],
    scope: Scope,
    place: number,
    dialect: ShellDialect,
  ) {
    const at = (index: number) =>
      this.paths(raw[index], live[index] ?? false, scope, place, dialect);
    const all = (indexes: number[]) => indexes.flatMap(at);
    const operands = this.operands(name, raw);
    const { removes, writes, reads } = this.effects;
    if (dialect === "powershell" && POWERSHELL_VERBS.test(name))
      return this.powershell(name, raw, (text, index) =>
        this.paths(text, live[index] ?? false, scope, place, dialect),
      );
    if (REMOVERS.test(name)) return void removes.push(...all(operands));
    if (/^(?:touch|mkdir|tee|sponge|truncate)$/.test(name))
      return void writes.push(...all(operands));
    if (name === "mv" || name === "cp" || name === "install" || name === "ln") {
      const target = raw.findIndex((word) => /^(?:-[a-zA-Z]*t|--target-directory=?)/.test(word));
      const glued =
        target >= 0
          ? /^(?:-[a-zA-Z]*t|--target-directory=?)(.+)$/s.exec(raw[target])?.[1]
          : undefined;
      const destination = target < 0 ? operands.at(-1) : glued === undefined ? target + 1 : -1;
      const sources = operands.filter(
        (index) => index !== destination && (target < 0 || index !== target + 1),
      );
      if (glued !== undefined)
        writes.push(...this.paths(glued, live[target] ?? false, scope, place, dialect));
      else if (destination !== undefined && (sources.length || name === "ln"))
        writes.push(...at(destination));
      (name === "mv" ? removes : reads).push(...all(name === "ln" ? [] : sources));
      return;
    }
    if (name === "dd")
      for (const [index, word] of raw.entries()) {
        const match = /^(of|if)=(.+)$/s.exec(word);
        if (match)
          (match[1] === "of" ? writes : reads).push(
            ...this.paths(match[2], live[index] ?? false, scope, place, dialect),
          );
      }
    if (
      (name === "sed" || name === "perl") &&
      raw.some((word) => /^-[a-zA-Z]*i|^--in-place/.test(word))
    ) {
      const scripted = raw.some((word) => word === "-e" || word === "-f");
      const files = operands.filter((index) => !/^-[ef]$/.test(raw[index - 1] ?? ""));
      writes.push(...all(scripted ? files : files.slice(1)));
    }
    if (name === "curl" || name === "wget") {
      const flag = name === "curl" ? /^(?:-o|--output)$/ : /^(?:-O|--output-document)$/;
      for (const [index, word] of raw.entries()) {
        if (flag.test(word) && raw[index + 1] !== undefined) writes.push(...at(index + 1));
        const glued = /^--output(?:-document)?=(.+)$/s.exec(word)?.[1];
        if (glued) writes.push(...this.paths(glued, live[index] ?? false, scope, place, dialect));
      }
    }
    if (name === "rsync" && raw.some((word) => /^--del(?:ete|$)/.test(word)) && operands.length)
      removes.push(...at(operands.at(-1)!));
    if (READERS.has(name))
      reads.push(...all(operands.filter((index) => !/^\d+$/.test(raw[index]))));
  }

  /** PowerShell's item verbs: `-Path`/`-LiteralPath` (or `-Path:x`), else the first positional; `-Destination`, else the second. */
  private powershell(
    name: string,
    raw: string[],
    pathOf: (text: string, index: number) => PathEffect[],
  ) {
    const named = raw.findIndex((word) => POWERSHELL_PATH.test(word));
    const glued = named >= 0 ? POWERSHELL_PATH.exec(raw[named])?.[1] : undefined;
    const positional = raw
      .map((_, index) => index)
      .filter(
        (index) =>
          index > 0 && !raw[index].startsWith("-") && !POWERSHELL_VALUE.test(raw[index - 1] ?? ""),
      );
    const destination = raw.findIndex((word) => /^-destination$/i.test(word));
    const operand = (index: number | undefined) =>
      index === undefined || index <= 0 || index >= raw.length ? [] : pathOf(raw[index], index);
    const source =
      glued !== undefined
        ? pathOf(glued, named)
        : named >= 0
          ? operand(named + 1)
          : operand(positional[0]);
    const { removes, writes, reads } = this.effects;
    if (/^(?:remove-item|ri|del|erase|rd)$/.test(name)) removes.push(...source);
    else if (/^(?:copy-item|copy|move-item|mi|move)$/.test(name)) {
      (name.startsWith("c") ? reads : removes).push(...source);
      writes.push(...operand(destination >= 0 ? destination + 1 : positional[named >= 0 ? 0 : 1]));
    } else writes.push(...source);
  }
}

const EMPTY = (): Effects => ({
  removes: [],
  writes: [],
  reads: [],
  git: [],
  commands: [],
  heavy: { lines: [], chain: false },
  selfMatch: [],
  unresolved: [],
  opaque: true,
});

/**
 * What `command` does, resolved once: never throws; a command the tokenizer
 * cannot analyze comes back `opaque` with every other field empty.
 */
export function effectsOf(command: string, ctx: EffectsEnv): Effects {
  try {
    const walk = new Walk(command, ctx);
    walk.script(command, ctx.dialect, 0, {
      dir: path.resolve(ctx.cwd),
      stack: [],
      vars: new Map(),
      untrusted: false,
    });
    const { effects } = walk;
    effects.heavy.chain = effects.heavy.lines.length > 1;
    return effects;
  } catch {
    return EMPTY();
  }
}
