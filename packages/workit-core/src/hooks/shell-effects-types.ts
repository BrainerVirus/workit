// What `effectsOf` (shell-effects.ts) reports about a shell command: facts
// only. Whether a fact allows or denies is each guard's policy.
import type { ShellDialect } from "./shell-words";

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
