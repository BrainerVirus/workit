// One rerun of a red test check's failing files, alone (#1223). It is advice:
// the check stays failed whatever the rerun does. A file that passes alone is
// likely flaky, one that fails alone gives a short output to read.
import fs from "node:fs";
import path from "node:path";
import { splitCommand } from "./check-config";
import { failingFiles, type TestRunner } from "./check-report";
import type { CheckRun } from "./checks";

/** More failing files than this are a broken change, not flakes. */
const MAX_RERUN_FILES = 10;
/** A rerun may take as long as the whole run did, or this if that was shorter. */
const MIN_RERUN_MS = 60_000;

/** One command that runs tests: a runner, or a repo script that may start one. */
type Leaf = {
  argv: string[];
  env: Record<string, string>;
  kind: TestRunner | "script";
  /** Where the runner's own arguments start. */
  tail: number;
};

const RUNNER_NAMES: Record<string, TestRunner> = {
  vitest: "vitest",
  jest: "jest",
  pytest: "pytest",
  "py.test": "pytest",
};
const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Package-manager flags that run a script somewhere else than here. */
const ELSEWHERE = /^(?:-w|-C|-F|-r|--(?:workspaces?|prefix|dir|cwd|filter|recursive))(?:=|$)/u;
/** Flags that take no value, so the word after one is a target. */
const SWITCHES = new Set([
  "--test",
  "--ci",
  "--run",
  "--silent",
  "--verbose",
  "--isolate",
  "--no-cov",
]);
for (const flag of ["--runInBand", "-i", "--runTestsByPath", "-q", "-v", "-s"]) SWITCHES.add(flag);
/** Stands for an unquoted glob, which only a shell would expand. */
const GLOB = "\0glob";
/** Flags that watch, wait for a debugger, or write files the first run already wrote. */
const UNSAFE =
  /^--(?:watch|ui|inspect|hot|cov|(?:collect-?)?coverage|experimental-test-coverage|junit|html|json|update|timings|test-update|test-reporter-destination|output-?file|reporter-outfile|report-log)|^-u$/iu;
/** Coverage and report files a config, not a flag, asked for. */
const WROTE_FILES =
  /% (?:Stmts|Funcs)\b|^-+ coverage: |Coverage (?:XML|HTML|LCOV|JSON) written|Coverage enabled with|generated xml file|report written to/imu;

const toolName = (word: string): string =>
  (word.split("/").at(-1) ?? "").replace(/\.(?:js|mjs|cjs)$/u, "");

const readText = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** Tokens from an INI/TOML `addopts` setting (single-line, TOML array, or indented INI continuation). */
function pytestAddopts(text: string, format: "ini" | "toml"): string[] {
  const lines = text.split(/\r?\n/u);
  let inSection = false;
  const collected: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || (format === "ini" && trimmed.startsWith(";")))
      continue;
    const section = /^\[([^\]]+)\]/u.exec(trimmed);
    if (section) {
      const name = section[1].trim();
      inSection =
        format === "toml"
          ? name === "tool.pytest.ini_options"
          : name === "pytest" || name === "tool:pytest";
      continue;
    }
    if (!inSection) continue;
    const match = /^addopts\s*=\s*(.*)$/u.exec(trimmed);
    if (!match) continue;
    let value = match[1].trim();
    if (format === "toml") {
      if (value.startsWith("[")) {
        while (!value.includes("]") && index + 1 < lines.length) {
          index += 1;
          value += ` ${lines[index].replace(/#.*$/u, "").trim()}`;
        }
        for (const item of value.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/gu))
          collected.push(...(item[1] ?? item[2] ?? "").split(/\s+/u));
      } else if (value.startsWith('"""') || value.startsWith("'''")) {
        const quote = value.slice(0, 3);
        let body = value.slice(3);
        while (!body.includes(quote) && index + 1 < lines.length) {
          index += 1;
          body += ` ${lines[index]}`;
        }
        body = body.slice(0, body.indexOf(quote) >= 0 ? body.indexOf(quote) : body.length);
        const words = splitCommand(body);
        collected.push(...(words instanceof Error ? body.split(/\s+/u) : words));
      } else {
        const stripped = value.replace(/\s+#.*$/u, "").trim();
        const unquoted =
          (stripped.startsWith('"') && stripped.endsWith('"')) ||
          (stripped.startsWith("'") && stripped.endsWith("'"))
            ? stripped.slice(1, -1)
            : stripped;
        const words = splitCommand(unquoted);
        collected.push(...(words instanceof Error ? unquoted.split(/\s+/u) : words));
      }
    } else {
      const parts = [value.replace(/\s+#.*$/u, "")];
      while (index + 1 < lines.length && /^[ \t]+\S/u.test(lines[index + 1])) {
        index += 1;
        parts.push(lines[index].replace(/\s+#.*$/u, "").trim());
      }
      const joined = parts.join(" ");
      const words = splitCommand(joined);
      collected.push(...(words instanceof Error ? joined.split(/\s+/u) : words));
    }
  }
  return collected.filter(Boolean);
}

const PYTEST_CONFIGS: ReadonlyArray<readonly [string, "ini" | "toml"]> = [
  ["pytest.ini", "ini"],
  [".pytest.ini", "ini"],
  ["pyproject.toml", "toml"],
  ["tox.ini", "ini"],
  ["setup.cfg", "ini"],
];

/** True when pytest's config `addopts` (or PYTEST_ADDOPTS) enables coverage or file reports. */
function pytestConfigUnsafe(cwd: string, argv: readonly string[]): boolean {
  const noCov = argv.includes("--no-cov");
  const isUnsafe = (word: string) =>
    UNSAFE.test(word) && !(noCov && /^--cov(?:=|-|$)/iu.test(word));
  const envOpts = process.env.PYTEST_ADDOPTS ?? "";
  if (envOpts.trim()) {
    const words = splitCommand(envOpts);
    if ((words instanceof Error ? envOpts.split(/\s+/u) : words).some(isUnsafe)) return true;
  }
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    for (const [name, format] of PYTEST_CONFIGS) {
      const text = readText(path.join(dir, name));
      if (!text) continue;
      const opts = pytestAddopts(text, format);
      if (opts.some(isUnsafe)) return true;
    }
    if (fs.existsSync(path.join(dir, ".git")) || path.dirname(dir) === dir) break;
  }
  return false;
}

/** Bun under CI=true refuses new snapshots yet still writes a header-only `.snap` file. */
const BUN_HEADER_ONLY_SNAP = /^\/\/ Bun Snapshot v1[^\n]*(?:\r?\n)*$/u;

function bunSnapPaths(cwd: string, files: readonly string[]): Array<{ dir: string; file: string }> {
  return files.map((file) => {
    const abs = path.resolve(cwd, file);
    const dir = path.join(path.dirname(abs), "__snapshots__");
    return { dir, file: path.join(dir, `${path.basename(abs)}.snap`) };
  });
}

function scriptsOf(cwd: string): Record<string, unknown> {
  try {
    const manifest = JSON.parse(readText(path.join(cwd, "package.json"))) as {
      scripts?: Record<string, unknown>;
    } | null;
    return manifest?.scripts ?? {};
  } catch {
    return {};
  }
}

/** The test commands of a package script's `&&` steps; its last step gets `extra`. */
function scriptLeaves(text: string, extra: string[], cwd: string, depth: number): Leaf[] {
  const steps = text.split("&&").map((step) => step.trim());
  return steps.flatMap((step, index) => {
    // Targets are replaced below, so a glob among them need not be expanded.
    const plain = /["']/u.test(step)
      ? step
      : step.replace(/(?<=\s)[\w./][\w./-]*[*?][\w./*?-]*(?=\s|$)/gu, GLOB);
    const words = splitCommand(plain);
    if (words instanceof Error) return [];
    const env: Record<string, string> = {};
    if (toolName(words[0]) === "cross-env") words.shift();
    while (/^[A-Za-z_]\w*=/u.test(words[0] ?? "")) {
      const [variable, value] = words.shift()!.split(/=(.*)/su);
      env[variable] = value;
    }
    const argv = index === steps.length - 1 ? [...words, ...extra] : words;
    return leavesOf(argv, cwd, depth + 1).map((leaf) => ({
      ...leaf,
      env: { ...env, ...leaf.env },
    }));
  });
}

/** The test commands `argv` runs, package scripts followed; empty when that cannot be told. */
function leavesOf(argv: string[], cwd: string, depth = 0): Leaf[] {
  if (depth > 5 || !argv.length) return [];
  /** The command that starts at word `from`, its words before that kept. */
  const wrapped = (from: number): Leaf[] =>
    leavesOf(argv.slice(from), cwd, depth + 1)
      .filter((leaf) => leaf.argv[0] === argv[from])
      .map((leaf) => ({
        ...leaf,
        argv: [...argv.slice(0, from), ...leaf.argv],
        tail: leaf.tail + from,
      }));
  const one = (kind: Leaf["kind"], tail: number): Leaf[] => [{ argv, env: {}, kind, tail }];
  const name = toolName(argv[0]);
  const second = argv[1] ?? "";
  if (name === "vitest") {
    // `vitest related`, `vitest bench` and the like take something else.
    if (/^(?:related|bench|watch|dev|list|typecheck)$/u.test(second)) return [];
    return one("vitest", second === "run" ? 2 : 1);
  }
  if (RUNNER_NAMES[name]) return one(RUNNER_NAMES[name], 1);
  if (name === "bun" && second === "test") return one("bun", 2);
  if (/^python[\d.]*$/u.test(name)) return second === "-m" ? wrapped(2) : [];
  if (/^(?:uv|poetry|pipenv|pdm)$/u.test(name)) return second === "run" ? wrapped(2) : [];
  if (/^(?:npx|bunx)$/u.test(name))
    return wrapped(/^(?:-y|--yes|--no|--no-install)$/u.test(second) ? 2 : 1);
  if (MANAGERS.has(name) && !second.startsWith("-")) {
    const explicit = second === "run" || second === "run-script";
    const script = scriptsOf(cwd)[explicit ? (argv[2] ?? "") : second];
    // npm runs only its own aliases without `run`.
    if (typeof script === "string" && (explicit || name !== "npm" || second === "test")) {
      const extra = argv.slice(explicit ? 3 : 2);
      const split = extra.indexOf("--");
      const own = split < 0 ? extra : extra.slice(0, split);
      if (own.some((word) => ELSEWHERE.test(word) || (name === "npm" && word.startsWith("-"))))
        return [];
      return scriptLeaves(script, [...own, ...extra.slice(own.length + 1)], cwd, depth);
    }
    if (second === "exec") return wrapped(argv[2] === "--" ? 3 : 2);
    if (name === "pnpm" || name === "yarn") return explicit ? [] : wrapped(1);
  }
  if (name === "node" || name === "bun" || name === "tsx") {
    if (name !== "bun" && argv.includes("--test")) return one("node", 1);
    const at = argv.findIndex((word, index) => index > 0 && !word.startsWith("-"));
    if (at < 0 || !/\.[cm]?[jt]s$/u.test(argv[at])) return [];
    const runner = RUNNER_NAMES[toolName(argv[at])];
    return runner ? one(runner, at + 1) : one("script", argv.length);
  }
  return [];
}

/** `args` without the targets and shard that chose which tests ran, and without reporters. */
function withoutTargets(args: readonly string[]): string[] {
  return args.filter((word, index) => {
    const before = args[index - 1] ?? "";
    if (/^--(?:shard|reporters?)$/u.test(before)) return false;
    if (/^--(?:shard|reporters?|runTestsByPath)(?:=|$)/u.test(word)) return false;
    if (word.startsWith("-")) return word !== "--";
    return before.startsWith("-") && !before.includes("=") && !SWITCHES.has(before);
  });
}

/** What makes a runner run once and leave coverage and report files alone, whatever its config says. */
const ONCE: Partial<Record<Leaf["kind"], string[]>> = {
  vitest: ["--coverage.enabled=false", "--reporter=default"],
  jest: ["--coverage=false", "--reporters=default", "--runTestsByPath"],
};

export type RerunCommand = {
  argv: string[];
  /** What the package script sets. */
  env: Record<string, string>;
  /** The `node_modules/.bin` directories a package manager would put on PATH. */
  binDirs: string[];
};

/** The command that runs only `files` with the one `runner` that `argv` starts, or null. */
export function rerunCommand(
  argv: readonly string[],
  cwd: string,
  runner: TestRunner,
  files: readonly string[],
): RerunCommand | null {
  const leaves = leavesOf([...argv], cwd);
  const [leaf, ...others] = leaves;
  if (!leaf || others.length || (leaf.kind !== "script" && leaf.kind !== runner)) return null;
  if (leaf.argv.some((word) => UNSAFE.test(word))) return null;
  if (leaf.kind === "vitest" && leaf.argv.includes("-w")) return null;
  // bunfig.toml can turn both on, and no flag turns them off.
  if (
    runner === "bun" &&
    /^\s*(?:coverage\s*=\s*true|junit\s*=)/mu.test(readText(path.join(cwd, "bunfig.toml")))
  )
    return null;
  // pytest addopts can enable --cov or report files without any CLI flag.
  if (runner === "pytest" && pytestConfigUnsafe(cwd, leaf.argv)) return null;
  const head = leaf.argv.slice(0, leaf.tail);
  const command = [
    ...head,
    ...(leaf.kind === "vitest" && head.at(-1) !== "run" ? ["run"] : []),
    ...withoutTargets(leaf.argv.slice(leaf.tail)),
    ...(ONCE[leaf.kind] ?? []),
    ...files.map((file) => (runner === "vitest" ? file : `./${file}`)),
  ];
  if (command.includes(GLOB)) return null;
  const binDirs: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const bin = path.join(dir, "node_modules", ".bin");
    if (fs.existsSync(bin)) binDirs.push(bin);
    if (path.dirname(dir) === dir) break;
  }
  return { argv: command, env: leaf.env, binDirs };
}

export type Rerun = {
  files: string[];
  /** Files that failed in the check and passed alone. */
  flaky: string[];
  /** Files that failed alone too. Both lists are empty when the rerun did not finish. */
  failed: string[];
  run: CheckRun;
};

/**
 * Rerun the failing files of `first`, once. `run` starts the rerun with a time
 * limit in ms, or answers null when the check has no time left for one or its
 * caller stopped it. Null when nothing was rerun.
 */
export async function rerunFailures(
  first: CheckRun,
  options: {
    argv: readonly string[];
    cwd: string;
    platform?: NodeJS.Platform;
    run: (command: RerunCommand, files: string[], limitMs: number) => Promise<CheckRun | null>;
  },
): Promise<Rerun | null> {
  if ((options.platform ?? process.platform) === "win32") return null;
  if (first.exitCode === 0 || first.timedOut || first.signal || first.spawnError) return null;
  if (WROTE_FILES.test(first.log)) return null;
  const report = failingFiles(first.log, options.cwd);
  if (!report?.files.length || report.files.length > MAX_RERUN_FILES) return null;
  const { files, runner } = report;
  const command = rerunCommand(options.argv, options.cwd, runner, files);
  if (!command) return null;
  const missingSnaps =
    runner === "bun"
      ? bunSnapPaths(options.cwd, files)
          .filter(({ file }) => !fs.existsSync(file))
          .map(({ dir, file }) => ({ dir, file, dirExisted: fs.existsSync(dir) }))
      : [];
  let run: CheckRun | null;
  try {
    run = await options.run(command, files, Math.max(MIN_RERUN_MS, first.durationMs));
  } finally {
    for (const snap of missingSnaps) {
      if (!fs.existsSync(snap.file)) continue;
      if (BUN_HEADER_ONLY_SNAP.test(readText(snap.file))) {
        fs.rmSync(snap.file, { force: true });
        if (!snap.dirExisted) {
          try {
            fs.rmdirSync(snap.dir);
          } catch {
            // Non-empty directory: leave other files alone.
          }
        }
      }
    }
  }
  if (!run) return null;
  if (run.timedOut || run.signal || run.spawnError) return { files, flaky: [], failed: [], run };
  if (run.exitCode === 0) return { files, flaky: files, failed: [], run };
  const named = failingFiles(run.log, options.cwd)?.files ?? [];
  const again = files.filter((file) => named.includes(file));
  // A red rerun that names none of them speaks for all of them.
  const failed = again.length ? again : files;
  return { files, flaky: files.filter((file) => !failed.includes(file)), failed, run };
}
