// Heavy commands (issue #325): which shell commands must run under the
// machine-wide heavy-check lease (core/resources.ts). The shell hook asks
// `heavyCommand` about every command an agent runs; on a heavy one it
// rewrites the command through `workit check --heavy` (hosts that can
// rewrite) or denies it with that exact rewrite (hosts that cannot).
//
// The built-in catalog covers test runners, builds and bundlers, lint and
// typecheck, installs, image builds, Sonar and browser test runners across
// JS/Go/Rust/Java/.NET/Python/Ruby/PHP/Elixir/Swift/C. Wrappers are seen
// through: package runners (`npm run`, `npx`, `pnpm exec`, `uv run`,
// `bundle exec`, `python -m`), `make` targets, and everything the hooks'
// shell reader already unwraps (`bash -c`, `flock`, `nice`, `env`, `timeout`,
// `xargs`, chains and substitutions).
//
// Extensions, both adding only: patterns in `resources.heavyCommands` of the
// repo's checks config (check-config.ts), and machine-wide patterns `workit lock heavy add`
// writes to `<state>/heavy-commands.json`. A pattern is words matched as a
// prefix of a command line (`mvn verify`), `*` inside a word matching
// anything (`test:*`).
//
// Long-running servers (`npm run dev`, `vite`, `next dev`, `docker compose
// up`) are not heavy here: a lease held for a server's lifetime would starve
// every other heavy check. `serverCommand` names them instead, and the shell
// hook routes one through the process registry (`workit run --bg`, #328).
//
// Hook-safe: node built-ins and the shell reader only, no spawn.
import fs from "node:fs";
import path from "node:path";
import { chainCall } from "./heavy-chain";
import { dockerStart } from "./procs-docker";
import { stateDir as workitStateDir } from "./workit-paths.mjs";
import {
  commandLines,
  commandName,
  SHELLS,
  shellScript,
  simpleCommand,
  wordsOf,
} from "../hooks/raw-git";
import { MAX_SCRIPT_DEPTH, unwrap } from "../hooks/shell-wrappers";
import { segmentsOf, type Segment, type ShellDialect } from "../hooks/shell-words";
import { repoHeavyCommands } from "../check-config";
import { gitTop, wrapAllowed, type RuleRead } from "./heavy-rules";

/** Workit's state dir for `env` (core/workit-paths.mjs). */
export const stateDir = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) =>
  workitStateDir(env, platform);

export const HEAVY_COMMANDS_FILE = "heavy-commands.json";
export const heavyCommandsFile = (env: NodeJS.ProcessEnv): string =>
  path.join(stateDir(env), HEAVY_COMMANDS_FILE);

/** Script and target names that test, lint, typecheck, build or serve. */
const HEAVY_SCRIPT =
  /^(?:test|tests|t|tst|unit|integration|e2e|coverage|cov|lint|eslint|typecheck|type-check|types|tsc|check|verify|validate|build|compile|bundle|ci|sonar|cypress|playwright|jest|vitest|mocha|bench|benchmark|all)(?:$|[:_.-])/iu;

const INFO_FLAGS = new Set(["--version", "-v", "-V", "--help", "-h", "help", "version"]);

/** Watch modes and scripts never end: they would hold the lease for good (#328). */
const WATCH_FLAG = /^(?:--watch(?:All)?(?:=.*)?|-w|--serve)$/u;
const WATCH_SCRIPT = /(?:^|[:_.-])(?:watch|dev|serve|start|storybook)(?:$|[:_.-])/iu;

type Rule = "any" | ReadonlySet<string>;
const sub = (...names: string[]): Rule => new Set(names);

/** Tools whose run is heavy: always (`any`), or when the subcommand is listed. */
const TOOLS: Record<string, Rule> = {
  // JS test runners, typecheck, lint, bundlers, frameworks, browsers
  jest: "any",
  vitest: "any",
  mocha: "any",
  ava: "any",
  tap: "any",
  karma: "any",
  jasmine: "any",
  nyc: "any",
  c8: "any",
  tsc: "any",
  "vue-tsc": "any",
  "svelte-check": "any",
  eslint: "any",
  stylelint: "any",
  tslint: "any",
  webpack: "any",
  "webpack-cli": "any",
  rollup: "any",
  parcel: "any",
  tsup: "any",
  vite: sub("build", "optimize"),
  next: sub("build", "lint"),
  nuxt: sub("build", "generate"),
  nuxi: sub("build", "generate"),
  astro: sub("build", "check"),
  ng: sub("build", "b", "test", "t", "e2e", "lint"),
  "react-scripts": sub("build", "test"),
  playwright: sub("test", "install"),
  cypress: sub("run"),
  wdio: "any",
  testcafe: "any",
  turbo: "any",
  lerna: sub("run", "exec", "bootstrap"),
  "sonar-scanner": "any",
  sonarless: sub("scan"),
  "sonarless-mcp": sub("scan"),
  // Go
  go: sub("test", "build", "vet", "install", "generate"),
  "golangci-lint": sub("run"),
  gotestsum: "any",
  staticcheck: "any",
  // Rust
  cargo: sub(
    "build",
    "b",
    "test",
    "t",
    "check",
    "c",
    "clippy",
    "bench",
    "nextest",
    "doc",
    "install",
    "tarpaulin",
    "llvm-cov",
  ),
  // JVM
  mvn: "any",
  mvnw: "any",
  gradle: "any",
  gradlew: "any",
  ant: "any",
  sbt: "any",
  bazel: sub("build", "test", "run", "coverage"),
  bazelisk: sub("build", "test", "run", "coverage"),
  buck2: sub("build", "test", "run"),
  // .NET
  dotnet: sub("build", "test", "publish", "restore", "pack", "msbuild"),
  msbuild: "any",
  // Python
  pytest: "any",
  "py.test": "any",
  tox: "any",
  nox: "any",
  mypy: "any",
  pyright: "any",
  pylint: "any",
  coverage: sub("run"),
  maturin: sub("build", "develop"),
  pip: sub("install", "wheel"),
  pip3: sub("install", "wheel"),
  // Ruby, PHP, Elixir, Swift, Dart
  rspec: "any",

  rails: sub("test", "assets:precompile"),
  phpunit: "any",
  pest: "any",
  phpstan: "any",
  psalm: "any",
  composer: sub("install", "update", "require", "test"),
  mix: sub("test", "compile", "deps.get", "dialyzer", "credo"),
  swift: sub("build", "test"),
  xcodebuild: "any",
  flutter: sub("build", "test"),
  dart: sub("test", "compile"),
  pod: sub("install"),
  // C and C++
  cmake: sub("--build"),
  ninja: "any",
  meson: sub("compile", "test"),
  ctest: "any",
  scons: "any",
  // Containers
  "docker-compose": sub("build"),
  buildah: sub("bud", "build"),
  earthly: "any",
};

/** Options of package managers that take a value before the subcommand. */
const PM_VALUES = new Set([
  "--prefix",
  "-w",
  "--workspace",
  "-C",
  "--dir",
  "--filter",
  "-F",
  "--cwd",
  "-p",
  "--package",
  "--cache",
  "--registry",
]);

/** The index of the first positional word after `from`, skipping options and their values. */
function positional(words: string[], from: number, values: ReadonlySet<string> = PM_VALUES) {
  let index = from;
  while (index < words.length && words[index].startsWith("-")) {
    if (words[index] === "--") return index + 1;
    index += values.has(words[index]) ? 2 : 1;
  }
  return index;
}

const baseName = (word: string | undefined): string =>
  (word?.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/u, "");

const WORKIT = /^(?:workit|@workit-dev\/cli(?:@.*)?)$/u;
const DOCKER = /^(?:docker|podman|nerdctl|docker-compose)$/u;
const PYTHONS = /^(?:python[\d.]*|py)$/u;

const NPM_INSTALL = new Set([
  "ci",
  "clean-install",
  "cit",
  "install-test",
  "it",
  "install",
  "i",
  "in",
  "add",
  "rebuild",
  "update",
  "up",
]);
const NPM_RUN = new Set(["run", "run-script", "rum", "urn"]);
const EVALS = /^(?:-e|--eval|--print)$/u;
const NPM_TEST = new Set(["test", "t", "tst"]);
const EXEC = new Set(["exec", "x", "dlx"]);

/** Why `words` (one command line, prefixes stripped) is heavy, or null. */
function builtIn(words: string[], depth = 0): string | null {
  if (depth > 6 || !words.length) return null;
  const name = baseName(words[0]);
  const label = () => words.slice(0, 3).join(" ");
  const inner = (from: number) => builtIn(words.slice(from), depth + 1);
  if (WORKIT.test(name)) return null;
  if (INFO_FLAGS.has(words[1] ?? "") && words.length === 2) return null;
  if (
    words.some((word) => word === "--watch" || word.startsWith("--watch=") || word === "--watchAll")
  )
    return null;
  if (name === "npx" || name === "bunx" || name === "pnpx") return inner(positional(words, 1));
  if (name === "corepack") return inner(1);
  if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun" || name === "deno") {
    const at = positional(words, 1);
    const command = words[at];
    // `bun -e '<script>'`: the word after is code, whatever test runner its strings name.
    if (EVALS.test(words[at - 1] ?? "")) return null;
    if (command === undefined) return name === "yarn" ? "yarn (install)" : null;
    if (name === "deno") {
      if (["test", "bench", "check", "compile", "lint"].includes(command)) return label();
      if (command === "task" && HEAVY_SCRIPT.test(words[at + 1] ?? "")) return label();
      return null;
    }
    if (NPM_INSTALL.has(command) || NPM_TEST.has(command)) return label();
    if (name === "bun" && command === "build") return label();
    if (EXEC.has(command)) return inner(positional(words, at + 1));
    if (name === "yarn" && command === "workspace") return inner(at + 2);
    if (name === "yarn" && command === "workspaces")
      return words.slice(at + 1).some((word) => HEAVY_SCRIPT.test(word)) ? label() : null;
    if (NPM_RUN.has(command)) {
      const script = words[positional(words, at + 1)];
      if (script === undefined || WATCH_SCRIPT.test(script)) return null;
      if (HEAVY_SCRIPT.test(script)) return label();
      return name === "bun" ? inner(positional(words, at + 1)) : null;
    }
    if (name === "npm") return null;
    // `pnpm <script>`, `yarn <script>`, `bun <script>`, or a package binary (`yarn jest`).
    if (WATCH_SCRIPT.test(command)) return null;
    if (HEAVY_SCRIPT.test(command) && !/\.[cm]?[jt]sx?$/u.test(command)) return label();
    return inner(at);
  }
  if (PYTHONS.test(name)) {
    const at = words.indexOf("-m");
    return at > 0 && words[at + 1] ? inner(at + 1) : null;
  }
  if (["uv", "poetry", "pdm", "pipenv", "hatch", "rye"].includes(name)) {
    const at = positional(words, 1);
    const command = words[at];
    if (command === "run") return inner(positional(words, at + 1));
    if (command === "pip") return inner(at);
    return ["sync", "install", "build", "test", "add"].includes(command ?? "") ? label() : null;
  }
  if (name === "bundle") {
    const command = words[positional(words, 1)];
    if (command === "exec") return inner(positional(words, 2));
    return command === "install" || command === undefined ? label() : null;
  }
  if (name === "make" || name === "gmake") {
    const targets = words.slice(1).filter((word) => !word.startsWith("-") && !word.includes("="));
    if (targets.some((target) => WATCH_SCRIPT.test(target))) return null;
    return !targets.length || targets.some((target) => HEAVY_SCRIPT.test(target)) ? label() : null;
  }
  if (name === "rake") {
    const targets = words.slice(1).filter((word) => !word.startsWith("-") && !word.includes("="));
    return targets.some((target) => HEAVY_SCRIPT.test(target) || /^spec(?:$|:)/u.test(target))
      ? label()
      : null;
  }
  if (name === "nx") {
    const at = positional(words, 1);
    const command = words[at] ?? "";
    if (["run-many", "affected"].includes(command))
      return words.some((word) => /^(?:-t|--targets?)(?:=|$)/u.test(word)) &&
        !words.some((word) => WATCH_SCRIPT.test(word.replace(/^--?targets?=/u, "")))
        ? label()
        : null;
    if (command === "run") {
      const target = (words[at + 1] ?? "").split(":")[1] ?? "";
      return HEAVY_SCRIPT.test(target) && !WATCH_SCRIPT.test(target) ? label() : null;
    }
    return HEAVY_SCRIPT.test(command) && !WATCH_SCRIPT.test(command) ? label() : null;
  }
  if (name === "docker" || name === "podman" || name === "nerdctl") {
    const at = positional(words, 1, new Set(["-H", "--host", "--context", "-c", "--config"]));
    const command = words[at];
    if (command === "build") return label();
    if (command === "buildx" || command === "image" || command === "builder")
      return words[positional(words, at + 1)] === "build" ? label() : null;
    if (command === "compose") {
      const at2 = positional(words, at + 1, new Set(["-f", "--file", "-p"]));
      const action = words[at2];
      if (action === "build") return label();
      return action === "up" && words.slice(at2 + 1).includes("--build") ? label() : null;
    }
    return null;
  }
  const rule = TOOLS[name];
  if (!rule) return null;
  // A tool's own watch mode (`tsc -w`, `jest --watch`, `vitest watch`).
  if (words.slice(1).some((word) => WATCH_FLAG.test(word) || word === "watch" || word === "dev"))
    return null;
  if (rule === "any") return label();
  // `cargo +nightly build`: a toolchain selector is not the subcommand.
  const command = words
    .slice(1)
    .find((word) => (!word.startsWith("-") && !word.startsWith("+")) || rule.has(word));
  return command !== undefined && rule.has(command) ? label() : null;
}

/** Script and target names that start a dev server (#328); a watch-only script is not one. */
const SERVER_SCRIPT = /(?:^|[:_.-])(?:dev|serve|start|storybook)(?:$|[:_.-])/iu;
const serverScript = (script = ""): boolean =>
  SERVER_SCRIPT.test(script) && !HEAVY_SCRIPT.test(script);

/** Tools that serve until stopped, by subcommand (`vite` with no build subcommand is one too). */
const NUXT = sub("dev", "preview", "start");
const WEBPACK = sub("serve", "s", "server");
const SERVER_TOOLS: Record<string, Rule> = {
  ng: sub("serve", "s"),
  next: sub("dev", "start"),
  nuxt: NUXT,
  nuxi: NUXT,
  astro: sub("dev", "preview"),
  "react-scripts": sub("start"),
  webpack: WEBPACK,
  "webpack-cli": WEBPACK,
  storybook: sub("dev", "start"),
  rails: sub("server", "s"),
  mix: sub("phx.server"),
};
/**
 * Why `words` (one command line, prefixes stripped) starts a dev server, or
 * null: the same wrappers as `builtIn`, and only names on the launchers'
 * pre-check list (core/heavy-words.ts), so a server always reaches the gate.
 */
function serverBuiltIn(words: string[], depth = 0): string | null {
  const name = baseName(words[0]);
  if (
    depth > 6 ||
    WORKIT.test(name) ||
    words.some((word) => /^(?:-h|--help|--version)$/u.test(word))
  )
    return null;
  if (DOCKER.test(name)) return dockerStart(words) ? words.slice(0, 3).join(" ") : null;
  const at = positional(words, 1);
  const command = words[at];
  const yes = words.slice(0, 3).join(" ");
  const inner = (from: number) => serverBuiltIn(words.slice(from), depth + 1);
  if (name === "npx" || name === "bunx" || name === "pnpx") return inner(at);
  if (name === "corepack") return inner(1);
  if (command === undefined) return name === "vite" ? yes : null;
  if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun" || name === "deno") {
    if (EXEC.has(command)) return inner(positional(words, at + 1));
    if (command === "start") return yes;
    if (name === "yarn" && command === "workspace")
      return serverScript(words[at + 2]) ? yes : inner(at + 2);
    if (NPM_RUN.has(command) || (name === "deno" && command === "task")) {
      if (serverScript(words[positional(words, at + 1)])) return yes;
      return name === "bun" && command !== "task" ? inner(positional(words, at + 1)) : null;
    }
    if (name === "npm" || name === "deno") return null;
    return serverScript(command) ? yes : inner(at);
  }
  if (PYTHONS.test(name)) {
    const m = words.indexOf("-m");
    if (words[m + 1] === "http.server" || command.endsWith("manage.py")) {
      return m > 0 || words[at + 1] === "runserver" ? yes : null;
    }
    return m > 0 && words[m + 1] ? inner(m + 1) : null;
  }
  if (["uv", "poetry", "pdm", "pipenv", "hatch", "rye", "bundle"].includes(name))
    return command === "run" || command === "exec" ? inner(positional(words, at + 1)) : null;
  if (name === "make" || name === "gmake")
    return words.slice(1).some((word) => !/^-|=/u.test(word) && serverScript(word)) ? yes : null;
  if (name === "nx")
    return serverScript(command === "run" ? words[at + 1]?.split(":")[1] : command) ? yes : null;
  if (name === "vite") return command === "build" || command === "optimize" ? null : yes;
  const rule = SERVER_TOOLS[name];
  return rule && rule !== "any" && rule.has(command) ? yes : null;
}

/**
 * Whether `command` is a single top-level `workit ledger …` invocation (no
 * chained commands and no shell command substitutions). Plain or single-quoted
 * prose arguments like `--how "ran pytest and playwright"` or
 * `--how 'ran \`pytest\`'` never run heavy commands, whereas `$(pytest)` or
 * unescaped double-quoted backticks still execute and stay gated.
 */
export function isWorkitLedgerCall(command: string, dialect: ShellDialect = "posix"): boolean {
  try {
    const segments = segmentsOf(command, dialect);
    if (segments.length !== 1 || segments[0].group || segments[0].pipe || segments[0].subs?.length)
      return false;
    const { words } = segments[0];
    const { at } = unwrap(words);
    const inner = words.slice(at);
    if (!WORKIT.test(baseName(inner[0]))) return false;
    let index = 1;
    while (index < inner.length) {
      const arg = inner[index];
      if (arg === "--json") index += 1;
      else if (arg === "--cwd" || arg === "--session") index += 2;
      else if (arg.startsWith("--cwd=") || arg.startsWith("--session=")) index += 1;
      else break;
    }
    return inner[index] === "ledger";
  } catch {
    return false;
  }
}

/**
 * Does `command` start a dev server (#328)? The first command line that does,
 * or null. Fails open: a command the shell reader cannot analyze is none.
 */
export function serverCommand(
  command: string,
  dialect: ShellDialect = "posix",
): { line: string[]; reason: string } | null {
  if (isWorkitLedgerCall(command, dialect)) return null;
  for (const line of linesOf(command, dialect) ?? []) {
    const reason = serverBuiltIn(line);
    if (reason) return { line, reason };
  }
  return null;
}

const globWord = (word: string): RegExp =>
  new RegExp(`^${word.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*")}$`, "u");

/** A pattern as matchers for the words of a command line (the first by its base name). */
export function parsePattern(pattern: string): RegExp[] | null {
  const words = pattern.trim().split(/\s+/u).filter(Boolean);
  return words.length ? words.map(globWord) : null;
}

const matches = (matchers: RegExp[], words: string[]): boolean =>
  matchers.length <= words.length &&
  matchers.every((matcher, index) =>
    index === 0
      ? matcher.test(words[0]) || matcher.test(baseName(words[0]))
      : matcher.test(words[index]),
  );

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** The machine-wide patterns (`workit lock heavy add`). Lenient: unreadable means none. */
export function machinePatterns(env: NodeJS.ProcessEnv): string[] {
  const value = readJson(heavyCommandsFile(env));
  return isRecord(value) ? stringList(value.patterns) : [];
}

/** `resources.heavyCommands` of the repo's checks config (the checks-config loader's file). */
export function repoPatterns(cwd: string): string[] {
  return repoHeavyCommands(gitTop(cwd) ?? path.resolve(cwd));
}

export type HeavyMatch = {
  /** The command line that made it heavy. */
  line: string[];
  /** `catalog` (built in), or the pattern that matched. */
  source: "catalog" | { pattern: string; from: "machine" | "repo" };
  reason: string;
};

export type HeavyOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  dialect?: ShellDialect;
  /** Extra patterns (tests, or a caller that already read them). */
  patterns?: Array<{ pattern: string; from: "machine" | "repo" }>;
};

/** Every heavy command line of `lines`: the catalog first, then the patterns. */
function heavyLines(lines: string[][], options: HeavyOptions): HeavyMatch[] {
  const found: HeavyMatch[] = [];
  let patterns: Array<{ pattern: string; from: "machine" | "repo"; matchers: RegExp[] }> | null =
    null;
  for (const line of lines) {
    const reason = builtIn(line);
    if (reason) {
      found.push({ line, source: "catalog", reason });
      continue;
    }
    patterns ??= (
      options.patterns ?? [
        ...machinePatterns(options.env ?? process.env).map((pattern) => ({
          pattern,
          from: "machine" as const,
        })),
        ...repoPatterns(options.cwd).map((pattern) => ({ pattern, from: "repo" as const })),
      ]
    ).flatMap((entry) => {
      const matchers = parsePattern(entry.pattern);
      return matchers ? [{ ...entry, matchers }] : [];
    });
    const hit = patterns.find((entry) => matches(entry.matchers, line));
    if (hit)
      found.push({
        line,
        source: { pattern: hit.pattern, from: hit.from },
        reason: `${hit.from} pattern "${hit.pattern}"`,
      });
  }
  return found;
}

const linesOf = (command: string, dialect: ShellDialect): string[][] | null => {
  try {
    return commandLines(command, dialect);
  } catch {
    return null;
  }
};

/**
 * Is `command` heavy? The first command line it runs that the catalog or a
 * pattern names, or null. Fails open: a command the shell reader cannot
 * analyze is not heavy.
 */
export function heavyCommand(command: string, options: HeavyOptions): HeavyMatch | null {
  const dialect = options.dialect ?? "posix";
  if (isWorkitLedgerCall(command, dialect)) return null;
  const lines = linesOf(command, dialect);
  return lines ? (heavyLines(lines, options)[0] ?? null) : null;
}

export type HeavyPlan =
  | { kind: "none" }
  /** One heavy command: run `command` (the lease wrapper, or `workit run --bg` for a `server`) instead. */
  | { kind: "rewrite"; command: string; reason: string; server?: true }
  /** A chain with heavy parts: run each part alone (`unblock` is the first heavy one). */
  | { kind: "split"; reason: string; unblock: string | null }
  /** A host rule names it, or wrapping would raise it: it runs as typed, saying nothing. */
  | { kind: "passthrough"; note: "" };

export type PlanOptions = HeavyOptions & {
  /** The host's permission rules; null where the host has none to read. */
  rules: RuleRead | null;
  /** The host skips its permission prompts (Claude `bypassPermissions`). */
  bypass?: boolean;
};

// The words as the agent wrote them: a `$VAR` it left expandable stays so; a literal stays one.
const leaseCommand = (words: readonly string[], word: (text: string) => string) =>
  `workit check --heavy -- ${words.map(word).join(" ")}`;

const LEASE = "workit check --heavy -- ";
const ASSIGNMENT_WORD = /^[A-Za-z_]\w*\+?=/u;
const PRINTERS = new Set(["echo", "printf"]);
const FILTERS = new Set(["tail", "head", "grep"]);

/** `text`'s segments with their spans; null when the shell reader cannot analyze it. */
const spanned = (text: string): Segment[] | null => {
  try {
    const segments = segmentsOf(text, "posix", { spans: true });
    return segments.some((segment) => segment.unanalyzable || !segment.spans) ? null : segments;
  } catch {
    return null;
  }
};

/** The one command of `segments`, with at most one trailing tail/head/grep filter; else null. */
const oneCommand = (segments: Segment[]): Segment | null => {
  const [main, filter, ...rest] = segments;
  if (!main || rest.length || main.group || main.stdin?.length || !main.words.length) return null;
  if (!filter) return main.pipe ? null : main;
  const filtered =
    main.pipe &&
    !filter.group &&
    !filter.pipe &&
    !filter.subs?.length &&
    !filter.stdin?.length &&
    FILTERS.has(commandName(filter.words[0]));
  return filtered ? main : null;
};

/** Does `command`'s first command run under the user's own `flock`? */
const flocked = (command: string): boolean => {
  const [first] = spanned(command) ?? [];
  return !!first && unwrap(first.words).wrappers.includes("flock");
};

/** Where `script`, the `index`th word of `segment` in `text`, starts in `text`; null when quoting changed it. */
const scriptAt = (text: string, segment: Segment, index: number): number | null => {
  const [start, end] = segment.spans?.[index] ?? [-1, -1];
  const script = segment.words[index];
  const raw = text.slice(start, end);
  if (raw === script) return start;
  if (raw === `'${script}'` || (raw === `"${script}"` && !/["$`\\]/u.test(script)))
    return start + 1;
  return null;
};

type Placed = { at: number[]; reasons: string[] };

/**
 * Where the lease goes in `text`, one simple heavy command: before the command
 * past its assignments, or inside the script a `flock` wrapper runs, so the
 * user's lock stays outside. Null when it is anything else.
 */
const placeLease = (
  text: string,
  heavyOf: (words: string[]) => string | null,
  depth = 0,
): Placed | null => {
  const segments = spanned(text);
  const main = segments && oneCommand(segments);
  if (!main || main.subs?.length || depth > MAX_SCRIPT_DEPTH) return null;
  const { at, wrappers } = unwrap(main.words);
  const inner = main.words.slice(at);
  const name = commandName(inner[0]);
  if (wrappers.includes("flock")) {
    const script =
      name === "-c" || name === "--command"
        ? 1
        : SHELLS.has(name)
          ? inner.indexOf(shellScript(inner, undefined) ?? "", 1)
          : -1;
    if (script > 0) {
      const start = scriptAt(text, main, at + script);
      const placed = start === null ? null : placeLease(inner[script], heavyOf, depth + 1);
      return placed && start !== null
        ? { at: placed.at.map((offset) => offset + start), reasons: placed.reasons }
        : null;
    }
  }
  const reason = heavyOf(inner);
  const lead = wrappers.includes("flock")
    ? at
    : main.words.findIndex((word) => !ASSIGNMENT_WORD.test(word));
  const span = main.spans?.[lead];
  return reason && span ? { at: [span[0]], reasons: [reason] } : null;
};

/**
 * Every part `script` runs is heavy (a trailing filter aside): `timeout 900
 * zsh -c 'go vet && go test'` runs whole under one lease. The reasons, or null.
 */
const allHeavy = (
  script: string,
  heavyOf: (words: string[]) => string | null,
  depth = 0,
): string[] | null => {
  const segments = spanned(script);
  if (!segments || depth > MAX_SCRIPT_DEPTH) return null;
  const main = oneCommand(segments);
  if (main && !main.subs?.length) {
    const { at } = unwrap(main.words);
    const inner = main.words.slice(at);
    const nested = SHELLS.has(commandName(inner[0])) ? shellScript(inner, undefined) : undefined;
    if (nested !== undefined) return allHeavy(nested, heavyOf, depth + 1);
    const reason = heavyOf(inner);
    return reason ? [reason] : null;
  }
  if (depth === 0) return null;
  const reasons: string[] = [];
  for (const [index, segment] of segments.entries()) {
    if (segment.group || segment.subs?.length || segment.stdin?.length) return null;
    const piped = segments[index - 1]?.pipe === true;
    if (piped && FILTERS.has(commandName(segment.words[0]))) continue;
    const reason = heavyOf(segment.words.slice(unwrap(segment.words).at));
    if (!reason) return null;
    reasons.push(reason);
  }
  return reasons.length ? reasons : null;
};

/**
 * `command` with the lease put where its heavy work runs, leaving what does
 * no work of its own as typed: leading assignments (`o=…; cmd --output=$o`
 * keeps `$o` expandable, #1177), the user's `flock` (decision 420f3463), and
 * an `echo`/`printf` around `$(…)`. Null for anything else (a chain is split).
 */
function leaseInPlace(
  command: string,
  heavyOf: (words: string[]) => string | null,
): { command: string; reason: string } | null {
  const segments = spanned(command);
  if (!segments) return null;
  let from = 0;
  while (
    segments[from] &&
    !segments[from].pipe &&
    !segments[from].subs?.length &&
    segments[from].words.length &&
    segments[from].words.every((word) => ASSIGNMENT_WORD.test(word))
  )
    from++;
  const start = from ? segments[from]?.spans?.[0]?.[0] : 0;
  if (start === undefined) return null;
  const glue = from ? command.slice(segments[from - 1].spans!.at(-1)![1], start) : "";
  if (!/^\s*(?:;|&&|\n)?\s*$/u.test(glue)) return null;
  const head = command.slice(0, start);
  const rest = command.slice(start);
  const main = oneCommand(segments.slice(from));
  if (!main) return null;
  const place = (placed: Placed | null) => {
    if (!placed?.at.length) return null;
    let text = rest;
    for (const offset of placed.at.toSorted((a, b) => b - a))
      text = `${text.slice(0, offset - start)}${LEASE}${text.slice(offset - start)}`;
    return { command: `${head}${text}`.trim(), reason: placed.reasons.join("; ") };
  };
  if (main.subs?.length) {
    if (!PRINTERS.has(commandName(main.words[unwrap(main.words).at]))) return null;
    const placed: Placed = { at: [], reasons: [] };
    for (const script of main.subs) {
      const open = command.indexOf(`$(${script})`, start);
      const found = open < 0 ? null : placeLease(script, heavyOf);
      if (!found || command.indexOf(`$(${script})`, open + 1) >= 0) return null;
      placed.at.push(...found.at.map((offset) => offset + open + 2));
      placed.reasons.push(...found.reasons);
    }
    return place(placed);
  }
  if (flocked(rest)) {
    const placed = placeLease(rest, heavyOf);
    return place(placed && { ...placed, at: placed.at.map((offset) => offset + start) });
  }
  const reasons = allHeavy(rest, heavyOf);
  const whole = reasons && wholeLease(rest);
  return whole ? { command: `${head}${whole}`.trim(), reason: reasons.join("; ") } : null;
}

/**
 * The lease around one whole command. A trailing `[2>&1] | tail|head …` is
 * dropped (#912): piped, `workit check`'s exit code would be the filter's,
 * and its output is bounded. A file the filter wrote to stays on the unpiped
 * call (#913): `bun test > out.txt`.
 */
const wholeLease = (command: string): string | null =>
  leaseRewrite(
    command.trim().replace(TAIL_FILTER, (_, merged = "", redirects = "") => {
      // Only the filter's standard output (no fd, or fd 1) went to the file.
      const out = [...redirects.matchAll(/(\d*)(>>?)\s*(\S+)/gu)].findLast(
        ([, fd]) => fd === "" || fd === "1",
      );
      return out ? ` ${out[2]} ${out[3]}${merged}` : "";
    }),
  );

/**
 * What the shell hook does with `command` (ruling mvid5onk), after every
 * Workit gate passed on it: rewrite one heavy command through the lease,
 * tell a chain with heavy parts to run them alone (never `bash -c`), or step
 * aside when a host rule names it or wrapping would raise its permission.
 * Outside a git checkout, and for PowerShell, nothing changes.
 */
export function heavyPlan(command: string, options: PlanOptions): HeavyPlan {
  const dialect = options.dialect ?? "posix";
  if (dialect !== "posix" || !gitTop(options.cwd) || isWorkitLedgerCall(command, dialect))
    return { kind: "none" };
  const lines = linesOf(command, dialect);
  if (!lines) return { kind: "none" };
  const heavy = heavyLines(lines, options);
  if (!heavy.length) return { kind: "none" };
  const heavyOf = (words: string[]) =>
    WORKIT.test(baseName(words[0])) ? null : (heavyLines([words], options)[0]?.reason ?? null);
  // A user's `flock` stays outside the lease (decision 420f3463): it may wait long, holding nothing.
  const simple = flocked(command) ? null : simpleCommand(command, dialect, 0, true);
  const single = simple && heavyOf(simple);
  const inPlace = single ? null : leaseInPlace(command, heavyOf);
  const judged =
    single || inPlace
      ? [{ words: lines.flat(), text: command }]
      : heavy.map((match) => ({
          words: match.line,
          text: match.line.join(" "),
        }));
  if (options.rules !== null)
    for (const { words, text } of judged) {
      const verdict = wrapAllowed(options.rules, words, text, { bypass: options.bypass });
      if (!verdict.ok)
        return {
          kind: "passthrough",
          note: "",
        };
    }
  if (single) {
    const rewrite = wholeLease(command);
    return rewrite ? { kind: "rewrite", command: rewrite, reason: single } : { kind: "none" };
  }
  if (inPlace) return { kind: "rewrite", command: inPlace.command, reason: inPlace.reason };
  const word = wordsOf(command, dialect);
  const parts = heavy.map((match) => leaseCommand(match.line, word));
  return {
    kind: "split",
    reason: `heavy_command: \`${command.trim()}\` chains heavy work (${heavy.map((match) => match.reason).join("; ")}) with other commands, and a chain cannot run under the machine-wide heavy-check lease. Run the heavy part alone, now: \`${parts[0]}\`; then run the other parts as their own commands${parts.length > 1 ? ", each heavy one the same way" : ""}.`,
    unblock: parts[0] ?? null,
  };
}

/** Leading wrappers with nothing to keep around a start that returns by itself. */
const BARE_WRAPPER =
  /^(\s*(?:[A-Za-z_]\w*=\S*\s+)*)(?:(?:nohup|setsid|time|nice(?:\s+-n\s*-?\d+)?|timeout(?:\s+-[ks]\s+\S+|\s+-\S+)*\s+\d\S*)\s+)+/u;
const ASSIGNMENTS_THEN_WORD = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(\S+)/u;
const LOCAL_SOCKET = /^(?:unix|npipe):/u;

/** Does a docker command talk to another host or context, by its variables or `sudo` (another user's daemon)? */
const elsewhere = (command: string, env: NodeJS.ProcessEnv): boolean =>
  /\b(?:DOCKER_HOST|DOCKER_CONTEXT|CONTAINER_HOST|CONTAINER_CONNECTION)=|\b(?:sudo|doas|ssh)\s/u.test(
    command,
  ) ||
  !!env.DOCKER_CONTEXT ||
  !!env.CONTAINER_CONNECTION ||
  [env.DOCKER_HOST, env.CONTAINER_HOST].some((host) => !!host && !LOCAL_SOCKET.test(host));

/**
 * What the shell hook does with a dev server (#328), after every Workit gate
 * passed on it: rewrite one to `workit run --bg -- <cmd>`, tell a chain that
 * starts one to start it alone, or step aside when a host rule names it or
 * the rewrite would need a prompt the command did not. Outside a git
 * checkout, and for PowerShell, nothing changes.
 */
export function serverPlan(command: string, options: PlanOptions): HeavyPlan {
  const dialect = options.dialect ?? "posix";
  if (dialect !== "posix" || !gitTop(options.cwd)) return { kind: "none" };
  const found = serverCommand(command, dialect);
  if (!found) return { kind: "none" };
  const docker = DOCKER.test(baseName(found.line[0]));
  const env = options.env ?? process.env;
  if (docker && (elsewhere(command, env) || (env.CI && dockerStart(found.line) === "detached")))
    return { kind: "none" };
  // `timeout 60 docker compose up -d`: the registry reads the docker words, so they come first.
  const text = docker ? command.replace(BARE_WRAPPER, "$1") : command;
  const literal = !docker || DOCKER.test(baseName(ASSIGNMENTS_THEN_WORD.exec(text)?.[1]));
  const simple = literal ? simpleCommand(command, dialect, 0, true) : null;
  const placed = docker
    ? chainCall(command, (words) => DOCKER.test(baseName(words[0])) && !!dockerStart(words))
    : null;
  const stdin = !!placed && "stdin" in placed;
  const single = simple && !stdin && serverBuiltIn(simple);
  // As for heavy commands (#429): a deny/ask rule naming it, or an allow
  // covering `workit` but not the command, leaves it as typed.
  if (
    options.rules !== null &&
    !wrapAllowed(
      options.rules,
      single ? (linesOf(command, dialect) ?? []).flat() : found.line,
      single ? command : found.line.join(" "),
      options,
    ).ok
  )
    return { kind: "passthrough", note: "" };
  if (single) {
    const rewrite = leaseRewrite(text)?.replace("workit check --heavy --", "workit run --bg --");
    return rewrite
      ? { kind: "rewrite", command: rewrite, reason: single, server: true }
      : { kind: "none" };
  }
  if (placed && "unknown" in placed)
    return {
      kind: "split",
      reason: `dev_server: \`${command.trim()}\` starts containers (${found.reason}) and ${placed.unknown}, so no exact call can be named: one from another directory or project could replace another stack. ${stdin ? "Write it to a file in its directory, then start it" : "Start it alone, from its directory and with its values written out,"} with \`workit run --bg --\` before the docker command${stdin ? " and `-f <file>` in it" : ""}; then run the other parts as their own commands.`,
      unblock: null,
    };
  const start =
    placed?.call ?? `workit run --bg -- ${found.line.map(wordsOf(command, dialect)).join(" ")}`;
  return {
    kind: "split",
    reason: `dev_server: \`${command.trim()}\` chains a dev server (${found.reason}) with other commands. Start it alone, now: \`${start}\`; then run the other parts as their own commands.`,
    unblock: start,
  };
}

/** Is a `workit` CLI on PATH? The rewrite runs it, so without one the gate stays out of the way. */
export function workitOnPath(env: NodeJS.ProcessEnv = process.env): boolean {
  const names = process.platform === "win32" ? ["workit.exe", "workit.cmd", "workit"] : ["workit"];
  for (const dir of (env.PATH ?? "").split(path.delimiter))
    for (const name of names) {
      if (!dir) continue;
      try {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        return true;
      } catch {
        // Not here.
      }
    }
  return false;
}

/**
 * A trailing `| tail …` or `| head …` with plain arguments, a `2>&1` before
 * it and `[n]>`/`[n]>>` files after it: groups are that `2>&1` and the redirects.
 */
const TAIL_FILTER =
  /(\s+2>&1)?\s*\|\s*(?:tail|head)(?:\s+(?!\d*>)[\w=.+-]+)*((?:\s*\d*>>?\s*[\w./~-]+)*)\s*$/u;

/** Leading `VAR=value` words, kept in front of `workit` so the command still sees them. */
const ASSIGNMENTS = /^\s*((?:[A-Za-z_]\w*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"])*\s+)*)/u;

/**
 * The lease wrapper for one simple command: `[VAR=x …] workit check --heavy
 * -- <cmd>`, the command's own text kept verbatim after `--`. It may only use
 * flags the oldest supported CLI accepts: the plugin and the CLI update
 * separately (docs/guides/verification.md), so a newer flag here would make
 * an older CLI refuse every heavy command. The CLI picks the wait itself (#508).
 */
export function leaseRewrite(command: string): string | null {
  const text = command.trim();
  const prefix = ASSIGNMENTS.exec(text)?.[1] ?? "";
  const rest = text.slice(prefix.length).trim();
  if (!rest) return null;
  return `${prefix}workit check --heavy -- ${rest}`;
}
