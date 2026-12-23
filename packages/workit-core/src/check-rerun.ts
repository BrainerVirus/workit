// One rerun of a red test check's failing files (#1223): a file that passes
// alone was flaky, and a second failure is the result.
//
// It reruns only what it can prove. The run's own report must name every
// failure (check-report.ts), the command must resolve to one test runner that
// takes file names, that runner must be the last thing the command runs, and
// the rerun's report must show as many tests passing as had failed. Otherwise
// the first failure stands. A file the branch changed has to pass twice, so
// one lucky pass cannot hide a failure the change itself introduced.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { splitCommand } from "./check-config";
import { readTestReport, type TestRunner } from "./check-report";
import { MAX_LOG_BYTES, TailBuffer, type CheckRun } from "./checks";
import { mergeBase } from "./git/rev";

/** More failing files than this are a broken change, not flakes. */
export const MAX_RERUN_FILES = 10;

type Leaf = {
  argv: string[];
  env: Record<string, string>;
  /** The runner `argv` starts, "script" for a repo script that may start one, "tool" for a build or lint step. */
  kind: TestRunner | "script" | "tool";
  /** Where the runner's own arguments start. */
  tail: number;
};

const RUNNER_NAMES: Record<string, TestRunner> = {
  vitest: "vitest",
  jest: "jest",
  pytest: "pytest",
  "py.test": "pytest",
};
/** Steps known to run no tests, so they may come before the runner. */
const TOOLS = new Set(
  "tsc vue-tsc eslint oxlint biome prettier oxfmt stylelint rimraf tsup rollup esbuild echo".split(
    " ",
  ),
);
const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const INTERPRETERS = new Set(["node", "bun", "tsx"]);
/** Flags that take no value, so the word after one is a target. */
const SWITCHES = new Set(
  "--test --ci --run --silent --verbose --coverage --isolate --runInBand -i --passWithNoTests --runTestsByPath -q -v -vv -s".split(
    " ",
  ),
);
/** Stands for an unquoted glob, which only a shell would expand. */
const GLOB = "\0glob";

const toolName = (word: string): string =>
  (word.split("/").at(-1) ?? "").replace(/\.(?:js|mjs|cjs)$/u, "");

/** The package.json scripts of `cwd` itself. */
function scriptsOf(cwd: string): Record<string, unknown> {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    } | null;
    return manifest?.scripts ?? {};
  } catch {
    return {};
  }
}

/** The commands of a package script and its pre/post scripts; null for any shell syntax but `&&`. */
function scriptLeaves(name: string, extra: string[], cwd: string, depth: number): Leaf[] | null {
  const scripts = scriptsOf(cwd);
  if (scripts[`post${name}`] !== undefined) return null;
  const leaves: Leaf[] = [];
  for (const [key, args] of [
    [`pre${name}`, []],
    [name, extra],
  ] as Array<[string, string[]]>) {
    const text = scripts[key];
    if (text === undefined && key !== name) continue;
    if (typeof text !== "string") return null;
    const parts = text.split("&&").map((part) => part.trim());
    for (const [index, part] of parts.entries()) {
      // Targets are replaced below, so a glob among them need not be expanded.
      const plain = /["']/u.test(part)
        ? part
        : part.replace(/(?<=\s)[\w./][\w./-]*[*?][\w./*?-]*(?=\s|$)/gu, GLOB);
      const words = splitCommand(plain);
      if (words instanceof Error) return null;
      const env: Record<string, string> = {};
      if (toolName(words[0]) === "cross-env") words.shift();
      while (/^[A-Za-z_]\w*=/u.test(words[0] ?? "")) {
        const [variable, value] = words.shift()!.split(/=(.*)/su);
        env[variable] = value;
      }
      const inner = leavesOf(
        index === parts.length - 1 ? [...words, ...args] : words,
        cwd,
        depth + 1,
      );
      if (!inner) return null;
      leaves.push(...inner.map((leaf) => ({ ...leaf, env: { ...env, ...leaf.env } })));
    }
  }
  return leaves;
}

/** What `argv` runs, package scripts followed; null when that cannot be told. */
function leavesOf(argv: string[], cwd: string, depth = 0): Leaf[] | null {
  if (depth > 5 || !argv.length) return null;
  /** The command that starts at word `from`, its words before that kept. */
  const wrapped = (from: number): Leaf[] | null => {
    const inner = leavesOf(argv.slice(from), cwd, depth + 1);
    if (inner?.length !== 1 || inner[0].argv[0] !== argv[from]) return null;
    const [leaf] = inner;
    return [{ ...leaf, argv: [...argv.slice(0, from), ...leaf.argv], tail: leaf.tail + from }];
  };
  const one = (kind: Leaf["kind"], tail: number): Leaf[] => [{ argv, env: {}, kind, tail }];
  const name = toolName(argv[0]);
  const second = argv[1] ?? "";
  if (RUNNER_NAMES[name]) {
    const run = name === "vitest" && second === "run";
    // `vitest related`, `vitest bench` and the like take something else.
    if (name === "vitest" && /^(?:related|bench|watch|dev|list|typecheck)$/u.test(second))
      return null;
    return one(RUNNER_NAMES[name], run ? 2 : 1);
  }
  if (name === "bun" && second === "test") return one("bun", 2);
  if (/^python[\d.]*$/u.test(name)) return second === "-m" ? wrapped(2) : null;
  if (/^(?:uv|poetry|pipenv|pdm)$/u.test(name)) return second === "run" ? wrapped(2) : null;
  if (/^(?:npx|bunx)$/u.test(name))
    return wrapped(/^(?:-y|--yes|--no|--no-install)$/u.test(second) ? 2 : 1);
  if (MANAGERS.has(name) && second && !second.startsWith("-")) {
    const scripts = scriptsOf(cwd);
    const explicit = second === "run" || second === "run-script";
    const script = explicit ? (argv[2] ?? "") : second;
    // npm runs only its own aliases without `run`.
    if (scripts[script] !== undefined && (explicit || name !== "npm" || script === "test")) {
      const extra = argv.slice(explicit ? 3 : 2);
      return scriptLeaves(script, extra[0] === "--" ? extra.slice(1) : extra, cwd, depth);
    }
    if (second === "exec") return wrapped(argv[2] === "--" ? 3 : 2);
    if (name === "pnpm" || name === "yarn") return explicit ? null : wrapped(1);
  }
  if (INTERPRETERS.has(name)) {
    if (name !== "bun" && argv.includes("--test")) return one("node", 1);
    const at = argv.findIndex((word, index) => index > 0 && !word.startsWith("-"));
    if (at < 0 || !/\.[cm]?[jt]s$/u.test(argv[at])) return null;
    const runner = RUNNER_NAMES[toolName(argv[at])];
    return runner ? one(runner, at + 1) : one("script", argv.length);
  }
  return TOOLS.has(name) ? one("tool", 1) : null;
}

/** `args` without the targets and shard that chose which tests ran. */
function withoutTargets(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (const [index, word] of args.entries()) {
    const before = args[index - 1] ?? "";
    const value = before.startsWith("-") && !before.includes("=") && !SWITCHES.has(before);
    if (before === "--shard" || word.startsWith("--shard")) continue;
    if (word.startsWith("-") ? word !== "--" : value) kept.push(word);
  }
  return kept;
}

export type RerunCommand = {
  argv: string[];
  /** What the package script sets, and its `node_modules/.bin` directories for PATH. */
  env: Record<string, string>;
  binDirs: string[];
};

/** The command that runs only `files` with the runner `argv` starts, or null. */
export function rerunCommand(
  argv: readonly string[],
  cwd: string,
  runner: TestRunner,
  files: readonly string[],
): RerunCommand | null {
  const leaves = leavesOf([...argv], cwd);
  const leaf = leaves?.at(-1);
  // An earlier step that may run tests could be the one that failed, with this one never started.
  if (!leaf || leaves!.slice(0, -1).some((step) => step.kind !== "tool")) return null;
  if (leaf.kind !== "script" && leaf.kind !== runner) return null;
  const targets = files.map((file) => (runner === "vitest" ? file : `./${file}`));
  const byPath = leaf.kind === "jest" && !leaf.argv.includes("--runTestsByPath");
  const command = [
    ...leaf.argv.slice(0, leaf.tail),
    ...withoutTargets(leaf.argv.slice(leaf.tail)),
    ...(byPath ? ["--runTestsByPath"] : []),
    ...targets,
  ];
  if (command.some((word) => word.includes(GLOB))) return null;
  const binDirs: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const bin = path.join(dir, "node_modules", ".bin");
    if (fs.existsSync(bin)) binDirs.push(bin);
    if (path.dirname(dir) === dir) break;
  }
  return { argv: command, env: leaf.env, binDirs };
}

const git = (cwd: string, args: string[]): string | null => {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 20_000 });
  return run.status === 0 ? run.stdout : null;
};

/** The files under `cwd` that differ from the merge base with `base`, untracked ones too; null when unknown. */
export function changedFiles(cwd: string, base: string | null): Set<string> | null {
  const from = base ? mergeBase(cwd, base, "HEAD") : null;
  if (!from) return null;
  const diff = git(cwd, ["diff", "--name-only", "--relative", "-z", from]);
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (diff === null || untracked === null) return null;
  return new Set([...diff.split("\0"), ...untracked.split("\0")].filter(Boolean));
}

export type Rerun = {
  files: string[];
  /** `unproven`: the rerun timed out, did not start or did not show the tests passing. */
  result: "passed" | "failed" | "unproven";
  durationMs: number;
};

export type RerunOutcome = {
  /** The check's result, with every run's output in its log and their durations added. */
  result: CheckRun;
  /** The run whose output explains the result. */
  shown: CheckRun;
  rerun: Rerun | null;
};

/** `last`'s ending with the whole check's output and time. */
function merged(last: CheckRun, runs: readonly CheckRun[], files: readonly string[][]): CheckRun {
  const log = new TailBuffer(MAX_LOG_BYTES);
  for (const [index, run] of runs.entries()) {
    if (index > 0) log.push(`\nworkit: rerun ${index}, alone: ${files[index - 1].join(", ")}\n`);
    log.push(run.log);
  }
  const total = (pick: (run: CheckRun) => number) =>
    runs.reduce((value, run) => value + pick(run), 0);
  const peaks = runs.flatMap((run) => run.maxRssKb ?? []);
  return {
    ...last,
    log: log.text(),
    durationMs: total((run) => run.durationMs),
    outputBytes: total((run) => run.outputBytes),
    truncated: runs.some((run) => run.truncated) || log.total > MAX_LOG_BYTES,
    cpuMs: runs.some((run) => run.cpuMs === null) ? null : total((run) => run.cpuMs ?? 0),
    maxRssKb: peaks.length ? Math.max(...peaks) : null,
  };
}

/**
 * Rerun the failing files of `first` once (twice for a file the branch
 * changed). `run` starts a rerun, or answers null when the check has no time
 * left for one or its caller stopped it.
 */
export async function rerunFailures(
  first: CheckRun,
  options: {
    argv: readonly string[];
    cwd: string;
    base: string | null;
    platform?: NodeJS.Platform;
    run: (command: RerunCommand, files: string[], spentMs: number) => Promise<CheckRun | null>;
  },
): Promise<RerunOutcome> {
  const stands: RerunOutcome = { result: first, shown: first, rerun: null };
  if ((options.platform ?? process.platform) === "win32") return stands;
  if (first.exitCode === 0 || first.timedOut || first.signal || first.spawnError || first.truncated)
    return stands;
  const report = readTestReport(first.log, options.cwd);
  if (!report?.failing.length || report.failing.length > MAX_RERUN_FILES) return stands;
  const files = report.failing;
  const runs = [first];
  const ran: string[][] = [];
  const settle = (result: Rerun["result"]): RerunOutcome => {
    const last = result === "unproven" ? first : runs.at(-1)!;
    return {
      result: runs.length > 1 ? merged(last, runs, ran) : first,
      shown: last,
      rerun: {
        files,
        result,
        durationMs: runs.slice(1).reduce((total, run) => total + run.durationMs, 0),
      },
    };
  };
  const changed = changedFiles(options.cwd, options.base);
  const again = files.filter((file) => changed?.has(file) ?? true);
  for (const batch of again.length ? [files, again] : [files]) {
    const command = rerunCommand(options.argv, options.cwd, report.runner, batch);
    if (!command) return stands;
    const spent = runs.reduce((total, run) => total + run.durationMs, 0);
    const next = await options.run(command, batch, spent);
    if (!next) return ran.length ? settle("unproven") : stands;
    runs.push(next);
    ran.push(batch);
    if (next.timedOut || next.spawnError) return settle("unproven");
    if (next.exitCode !== 0) return settle("failed");
    const proof = readTestReport(next.log, options.cwd);
    const needed = batch === files ? Math.max(1, report.failed) : 1;
    const shown =
      proof?.runner === report.runner &&
      proof.failed === 0 &&
      proof.passed >= needed &&
      (proof.files ?? batch.length) >= batch.length;
    if (!shown) return settle("unproven");
  }
  return settle("passed");
}
