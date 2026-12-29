// Affected-test selection for user repositories (#1136): given a git diff
// against the branch's base (plus staged, unstaged and untracked edits), run
// only the tests related to changed modules through the repo's own runner
// (Vitest, Jest or Bun). Any change that cannot be mapped safely (manifests,
// lockfiles, compiler/test configs, .env files, shared setup/mocks, deleted
// source modules, non-code assets, or an unsupported runner) falls back to the
// full test suite and states why. The full `test` check remains the evidence
// verdicts ask for.
import fs from "node:fs";
import path from "node:path";
import { checkRoot, loadCheckConfig, type CheckConfig } from "./check-config";
import { defaultBase } from "./git/default-base";
import { headSha, resolveRef, worktreeTop } from "./git/rev";
import { askGit } from "./git/run";

export const AFFECTED_RUNNERS = ["vitest", "jest", "bun"] as const;
type AffectedRunner = (typeof AFFECTED_RUNNERS)[number];
export type RunnerChoice = "auto" | AffectedRunner;

type ChangedFile = {
  /** Repo-relative POSIX path. */
  path: string;
  status: "added" | "modified" | "deleted";
};

type UnmappableFile = {
  path: string;
  reason: string;
};

type DetectedRunner = {
  runner: AffectedRunner | null;
  source: string;
  /** Command to run the full test suite when falling back. */
  fullCommand: string[] | null;
  /** Human-readable name when `package.json` or ecosystem defaults name an unsupported runner. */
  unsupportedLabel?: string;
};

export type AffectedPlan = {
  root: string;
  base: string | null;
  baseSha: string | null;
  runner: AffectedRunner | null;
  runnerSource: string;
  mode: "affected" | "full" | "none";
  reason: string;
  changedFiles: string[];
  mappableFiles: string[];
  unmappable: UnmappableFile[];
  ignoredFiles: string[];
  /** Command to execute; null when `mode === "none"` or no full-suite command is available. */
  argv: string[] | null;
  /** `node_modules/.bin` directories to prepend to PATH when spawning the runner. */
  binDirs: string[];
};

const MAPPABLE_SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/u;
const TEST_FILE = /(?:(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$)/u;

// Only well-known documentation files and assets under docs/ are safe to skip;
// `.mdx`, `.svg`, `.txt` fixtures, and non-doc `.md` files (e.g. prompts) stay
// unmappable so tests that import or read them still run.
const IGNORABLE_DOC =
  /(?:^|\/)(?:README|CHANGELOG|HISTORY|CONTRIBUTING|LICENSE|COPYING|NOTICE|AUTHORS|CODEOWNERS|SECURITY|SUPPORT)(?:\.(?:md|txt|rst|adoc))?$|^docs\/.*\.(?:md|txt|rst|adoc|png|jpe?g|gif|webp|ico|pdf|drawio)$|^[^/]+\.(?:md|rst|adoc)$|^\.github\/.*\.md$/iu;
const IGNORABLE_META =
  /(?:^|\/)(?:\.gitignore|\.gitattributes|\.editorconfig|\.prettierignore|\.eslintignore|\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+|\.oxfmtrc(?:\.[^/]+)?|oxfmt\.json|\.markdownlint[^/]*)$|^(?:\.vscode|\.idea|\.workit|\.github\/(?:ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE)|\.gitlab\/(?:merge_request_templates|issue_templates))\//u;

const MANIFEST_OR_LOCKFILE =
  /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc(?:\.yml)?|bun\.lockb?|\.npmrc|\.nvmrc|\.node-version)$/u;
const TEST_CONFIG =
  /(?:^|\/)(?:vitest\.(?:config|workspace|projects)(?:\.[^/]+)?\.(?:[cm]?[jt]s|json)|jest\.(?:config|preset|projects)(?:\.[^/]+)?\.(?:[cm]?[jt]s|json)|bunfig\.toml)$/u;
const BUILD_OR_COMPILER_CONFIG =
  /(?:^|\/)(?:[jt]sconfig(?:\.[^/]+)?\.json|babel\.config\.[^/]+|\.babelrc(?:\.[^/]+)?|swc\.config\.[^/]+|\.swcrc|esbuild\.[^/]+|tsup\.config\.[^/]+|rollup\.config\.[^/]+|webpack\.config\.[^/]+|vite\.config\.[^/]+|next\.config\.[^/]+|nuxt\.config\.[^/]+|astro\.config\.[^/]+|svelte\.config\.[^/]+|remix\.config\.[^/]+|angular\.json|nx\.json|turbo\.json)$/u;
const ENV_FILE = /(?:^|\/)\.env(?:\.[^/]+)?$/u;
const SHARED_SETUP_OR_MOCK =
  /(?:^|\/)(?:(?:setup[-_.]?tests?|test[-_.]?setup|global[-_.]?(?:setup|teardown)|(?:vitest|jest)\.setup|preload)\.[cm]?[jt]sx?$|__mocks__\/)/iu;

/** Conservative argv character caps to stay under cmd.exe (8,191 chars) and POSIX E2BIG. */
const MAX_ARGV_CHARS_WIN32 = 4_000;
const MAX_ARGV_CHARS_POSIX = 32_000;

/** Package scripts that are placeholders or task wrappers rather than an explicit test runner. */
const PLACEHOLDER_OR_WRAPPER_SCRIPT =
  /no test specified|^(?:(?:npm|pnpm|yarn|bun)\s+(?:run|test)\b|(?:pnpm|yarn)\s+[a-z0-9:_-]+$|(?:(?:npx|bunx|pnpm\s+exec|yarn)\s+)?(?:turbo|nx|lerna|wireit)\b)/iu;

const toPosix = (value: string): string => value.replaceAll("\\", "/");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (file: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const packageManager = (root: string): "bun" | "pnpm" | "yarn" | "npm" => {
  const has = (file: string) => fs.existsSync(path.join(root, file));
  if (has("bun.lock") || has("bun.lockb")) return "bun";
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  return "npm";
};

const hasConfigMatching = (root: string, pattern: RegExp): string | null => {
  try {
    const entries = fs.readdirSync(root);
    return entries.find((name) => pattern.test(name)) ?? null;
  } catch {
    return null;
  }
};

const plainRunnerScript = (script: string, runner: AffectedRunner): boolean => {
  const trimmed = script.trim();
  if (runner === "vitest")
    return /^(?:(?:npx|bunx|pnpm\s+exec|yarn)\s+)?vitest(?:\s+run)?$/u.test(trimmed);
  if (runner === "jest") return /^(?:(?:npx|bunx|pnpm\s+exec|yarn)\s+)?jest$/u.test(trimmed);
  return /^bun\s+test$/u.test(trimmed);
};

const defaultFullCommand = (runner: AffectedRunner): string[] =>
  runner === "vitest" ? ["vitest", "run"] : runner === "jest" ? ["jest"] : ["bun", "test"];

const isWorkitBinary = (word: string): boolean =>
  /^(?:(?:.*[\\/])?workit(?:-cli)?(?:\.(?:exe|cmd|bat|ps1|m?js))?|@workit-dev\/cli(?:@[\w.-]+)?)$/iu.test(
    word,
  );

/** Whether a shell script string invokes `workit test-affected` (or `workit check test-affected`). */
const invokesSelfScript = (script: string): boolean =>
  /(?:^|[\s;&|()])(?:(?:[^\s;&|()]*[\\/])?workit(?:-cli)?|@workit-dev\/cli(?:@[\w.-]+)?)\b[\s\S]*\btest-affected\b/iu.test(
    script,
  );

/** Whether an argv invokes `workit test-affected` directly or via package.json's self-invoking test script. */
function invokesSelfArgv(argv: readonly string[], testScriptInvokesSelf: boolean): boolean {
  const workitIndex = argv.findIndex(isWorkitBinary);
  if (workitIndex >= 0 && argv.slice(workitIndex + 1).includes("test-affected")) return true;
  if (
    argv.some((word) => /[\\/]workit-cli[\\/]src[\\/]main\.ts$/u.test(word)) &&
    argv.includes("test-affected")
  ) {
    return true;
  }
  if (testScriptInvokesSelf) {
    const first = argv[0]?.toLowerCase() ?? "";
    if (
      (first === "npm" || first === "pnpm" || first === "yarn" || first === "bun") &&
      ((argv[1] === "run" && argv[2] === "test") ||
        (argv[1] === "run-script" && argv[2] === "test") ||
        (first !== "bun" && argv[1] === "test"))
    ) {
      return true;
    }
  }
  return false;
}

/** Append passthrough runner args, inserting `--` for `npm run|test` when needed. */
function appendExtraArgs(baseCommand: readonly string[], extraArgs: readonly string[]): string[] {
  if (extraArgs.length === 0) return [...baseCommand];
  const isNpmScript =
    baseCommand[0] === "npm" &&
    (baseCommand[1] === "run" || baseCommand[1] === "run-script" || baseCommand[1] === "test");
  if (isNpmScript && !baseCommand.includes("--") && extraArgs[0] !== "--") {
    return [...baseCommand, "--", ...extraArgs];
  }
  return [...baseCommand, ...extraArgs];
}

/** Collect `node_modules/.bin` directories from `root` up to filesystem root. */
function collectBinDirs(root: string): string[] {
  const dirs: string[] = [];
  for (let current = path.resolve(root); ; current = path.dirname(current)) {
    const bin = path.join(current, "node_modules", ".bin");
    if (fs.existsSync(bin)) dirs.push(bin);
    const parent = path.dirname(current);
    if (parent === current) break;
  }
  return dirs;
}

/** Extract setup/globalSetup paths declared inline under `package.json`'s `jest` key. */
function packageJestSetupFiles(root: string): Set<string> {
  const out = new Set<string>();
  const manifest = readJson(path.join(root, "package.json"));
  const jest = manifest && isRecord(manifest.jest) ? manifest.jest : null;
  if (!jest) return out;
  const add = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    const cleaned = toPosix(value.trim())
      .replace(/^<rootDir>\//u, "")
      .replace(/^\.\//u, "");
    if (cleaned) out.add(cleaned);
  };
  for (const key of ["setupFiles", "setupFilesAfterEnv"]) {
    const list = jest[key];
    if (Array.isArray(list)) for (const entry of list) add(entry);
  }
  add(jest.globalSetup);
  add(jest.globalTeardown);
  return out;
}

/**
 * Detect the repo's test runner for related-test selection (Vitest, Jest, or
 * Bun) from `package.json` and root config files, along with its full-suite
 * fallback command.
 */
export function detectAffectedRunner(
  root: string,
  choice: RunnerChoice = "auto",
  config: CheckConfig = loadCheckConfig(root),
): DetectedRunner {
  const manifest = readJson(path.join(root, "package.json"));
  const scripts = manifest && isRecord(manifest.scripts) ? manifest.scripts : {};
  const rawTestScript = typeof scripts.test === "string" ? scripts.test.trim() : "";
  const testScriptInvokesSelf = Boolean(rawTestScript && invokesSelfScript(rawTestScript));
  const testScript = testScriptInvokesSelf ? "" : rawTestScript;

  const rawConfiguredTest =
    !config.error && config.source !== "defaults"
      ? (config.checks.find((entry) => entry.name === "test")?.argv ?? null)
      : null;
  const configuredTest =
    rawConfiguredTest && !invokesSelfArgv(rawConfiguredTest, testScriptInvokesSelf)
      ? rawConfiguredTest
      : null;

  const rawDefaultTest = !config.error
    ? (config.checks.find((entry) => entry.name === "test")?.argv ?? null)
    : null;
  const defaultTest =
    rawDefaultTest && !invokesSelfArgv(rawDefaultTest, testScriptInvokesSelf)
      ? rawDefaultTest
      : null;

  if (choice !== "auto") {
    return {
      runner: choice,
      source: `explicit --runner ${choice}`,
      fullCommand: defaultFullCommand(choice),
    };
  }

  const deps = {
    ...(manifest && isRecord(manifest.dependencies) ? manifest.dependencies : {}),
    ...(manifest && isRecord(manifest.devDependencies) ? manifest.devDependencies : {}),
  };

  const fullFor = (runner: AffectedRunner): string[] => {
    if (configuredTest) return [...configuredTest];
    if (testScript && !plainRunnerScript(testScript, runner)) {
      return [packageManager(root), "run", "test"];
    }
    return defaultFullCommand(runner);
  };

  // 1. package.json scripts.test wins because it names the active runner directly.
  if (testScript) {
    const matched: AffectedRunner[] = [];
    if (/\bvitest\b/u.test(testScript)) matched.push("vitest");
    if (/\bjest\b/u.test(testScript)) matched.push("jest");
    if (/\bbun\s+test\b/u.test(testScript)) matched.push("bun");
    if (matched.length === 1) {
      const [runner] = matched;
      return {
        runner,
        source: "package.json scripts.test",
        fullCommand: fullFor(runner),
      };
    }
    if (matched.length > 1) {
      return {
        runner: null,
        source: "package.json scripts.test",
        fullCommand: defaultTest ? [...defaultTest] : null,
        unsupportedLabel: `ambiguous test script "${testScript}" (${matched.join(" and ")})`,
      };
    }
    // An explicit unsupported runner (e.g. mocha, node --test, ava) must NOT
    // fall through to devDependencies; only placeholders or task wrappers do.
    if (!PLACEHOLDER_OR_WRAPPER_SCRIPT.test(testScript)) {
      return {
        runner: null,
        source: "package.json scripts.test",
        fullCommand: defaultTest ? [...defaultTest] : null,
        unsupportedLabel: `test script "${testScript}"`,
      };
    }
  }

  // 2. Dependencies in package.json.
  const hasVitestDep = typeof deps.vitest === "string";
  const hasJestDep = typeof deps.jest === "string";
  if (hasVitestDep && !hasJestDep) {
    return {
      runner: "vitest",
      source: "package.json dependencies",
      fullCommand: fullFor("vitest"),
    };
  }
  if (hasJestDep && !hasVitestDep) {
    return { runner: "jest", source: "package.json dependencies", fullCommand: fullFor("jest") };
  }

  // 3. Config files at repo root (also disambiguates repos with both deps installed).
  const vitestConfig = hasConfigMatching(root, /^vitest\.(?:config|workspace|projects)\./u);
  const jestConfig = hasConfigMatching(root, /^jest\.(?:config|preset|projects)\./u);
  if (vitestConfig && !jestConfig) {
    return { runner: "vitest", source: vitestConfig, fullCommand: fullFor("vitest") };
  }
  if (jestConfig && !vitestConfig) {
    return { runner: "jest", source: jestConfig, fullCommand: fullFor("jest") };
  }
  if (hasVitestDep && hasJestDep) {
    return {
      runner: null,
      source: "ambiguous package.json (both vitest and jest installed)",
      fullCommand: defaultTest ? [...defaultTest] : null,
      unsupportedLabel: "ambiguous vitest and jest setup (pass --runner vitest|jest)",
    };
  }

  // 4. Bun project without vitest/jest.
  if (
    !testScript &&
    (fs.existsSync(path.join(root, "bunfig.toml")) ||
      fs.existsSync(path.join(root, "bun.lock")) ||
      fs.existsSync(path.join(root, "bun.lockb")))
  ) {
    const source = fs.existsSync(path.join(root, "bunfig.toml"))
      ? "bunfig.toml"
      : fs.existsSync(path.join(root, "bun.lock"))
        ? "bun.lock"
        : "bun.lockb";
    return { runner: "bun", source, fullCommand: fullFor("bun") };
  }

  return {
    runner: null,
    source: testScript ? "package.json scripts.test" : config.source,
    fullCommand: defaultTest ? [...defaultTest] : null,
    ...(testScript ? { unsupportedLabel: `test script "${testScript}"` } : {}),
  };
}

/** Why a changed file cannot be mapped to related tests, or null when it can. */
function unmappableReason(entry: ChangedFile, extraSetupFiles: ReadonlySet<string>): string | null {
  const file = entry.path;
  if (MANIFEST_OR_LOCKFILE.test(file)) return `${file} is a package manifest or lockfile`;
  if (TEST_CONFIG.test(file)) return `${file} is a test runner config`;
  if (BUILD_OR_COMPILER_CONFIG.test(file)) return `${file} is a build or compiler config`;
  if (ENV_FILE.test(file)) return `${file} is an environment file`;
  if (extraSetupFiles.has(file) || (!TEST_FILE.test(file) && SHARED_SETUP_OR_MOCK.test(file))) {
    return `${file} is a shared test setup or global mock file`;
  }
  if (!MAPPABLE_SOURCE.test(file)) return `${file} is not a mappable source module`;
  if (entry.status === "deleted" && !TEST_FILE.test(file)) {
    return `${file} was deleted`;
  }
  return null;
}

/** Partition changed repo-relative files into mappable modules, unmappable files, and ignored docs/meta. */
export function classifyChangedFiles(
  changed: readonly ChangedFile[],
  extraSetupFiles: ReadonlySet<string> = new Set(),
): {
  mappable: string[];
  unmappable: UnmappableFile[];
  ignored: string[];
} {
  const mappable: string[] = [];
  const unmappable: UnmappableFile[] = [];
  const ignored: string[] = [];

  for (const entry of changed) {
    const file = toPosix(entry.path);
    const normalized: ChangedFile = { ...entry, path: file };
    if (
      !MANIFEST_OR_LOCKFILE.test(file) &&
      !TEST_CONFIG.test(file) &&
      !BUILD_OR_COMPILER_CONFIG.test(file) &&
      !ENV_FILE.test(file) &&
      (IGNORABLE_DOC.test(file) || IGNORABLE_META.test(file))
    ) {
      ignored.push(file);
      continue;
    }
    const reason = unmappableReason(normalized, extraSetupFiles);
    if (reason) {
      unmappable.push({ path: file, reason });
      continue;
    }
    // A deleted test file has nothing left to run.
    if (normalized.status === "deleted" && TEST_FILE.test(file)) {
      ignored.push(file);
      continue;
    }
    mappable.push(file);
  }

  return {
    mappable: [...new Set(mappable)].toSorted(),
    unmappable,
    ignored: [...new Set(ignored)].toSorted(),
  };
}

/** Parse `git diff --no-renames --name-status -z` output into ChangedFile entries. */
function parseNameStatusZ(output: string): ChangedFile[] {
  const tokens = output.split("\0");
  const files: ChangedFile[] = [];
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const status = tokens[index];
    const file = tokens[index + 1];
    if (!status || !file) continue;
    const code = status[0];
    files.push({
      path: toPosix(file),
      status: code === "D" ? "deleted" : code === "A" ? "added" : "modified",
    });
  }
  return files;
}

/** Collect committed (against base), staged, unstaged, and untracked files in `root`. */
function collectChangedFiles(
  root: string,
  explicitBase: string | null = null,
):
  | { ok: true; base: string | null; baseSha: string | null; files: ChangedFile[] }
  | { ok: false; kind: "invalid_base" | "not_git" | "git_failed"; error: string } {
  const top = worktreeTop(root);
  if (!top) return { ok: false, kind: "not_git", error: "not inside a git repository" };

  let base = explicitBase;
  if (base !== null) {
    if (!resolveRef(top, base)) {
      return { ok: false, kind: "invalid_base", error: `cannot resolve base ref "${base}"` };
    }
  } else {
    base = defaultBase(top);
  }

  const head = headSha(top);
  let baseSha: string | null = null;
  if (base && head) {
    const mb = askGit(top, ["merge-base", base, "HEAD"]);
    if (mb.ok && mb.stdout.trim()) {
      baseSha = mb.stdout.trim();
    } else if (explicitBase !== null) {
      return {
        ok: false,
        kind: "invalid_base",
        error: `no merge base between "${explicitBase}" and HEAD`,
      };
    } else {
      return {
        ok: false,
        kind: "git_failed",
        error: `no merge base between "${base}" and HEAD (shallow clone or unrelated history)`,
      };
    }
  }

  const byPath = new Map<string, ChangedFile>();
  const diffRef = baseSha ?? head;
  if (diffRef) {
    const diff = askGit(top, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-status",
      "-z",
      diffRef,
      "--",
    ]);
    if (!diff.ok) {
      return {
        ok: false,
        kind: "git_failed",
        error: `git diff failed: ${diff.stderr.trim() || "unknown error"}`,
      };
    }
    for (const entry of parseNameStatusZ(diff.stdout)) byPath.set(entry.path, entry);
  } else {
    // Unborn HEAD: read staged entries from porcelain status.
    const status = askGit(top, ["status", "--porcelain=v1", "-z", "--no-renames"]);
    if (!status.ok) {
      return {
        ok: false,
        kind: "git_failed",
        error: `git status failed: ${status.stderr.trim() || "unknown error"}`,
      };
    }
    for (const entry of status.stdout.split("\0")) {
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const file = toPosix(entry.slice(3));
      if (!file || xy === "??") continue;
      byPath.set(file, {
        path: file,
        status: xy.includes("D") ? "deleted" : xy.includes("A") ? "added" : "modified",
      });
    }
  }

  const untracked = askGit(top, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!untracked.ok) {
    return {
      ok: false,
      kind: "git_failed",
      error: `git ls-files failed: ${untracked.stderr.trim() || "unknown error"}`,
    };
  }
  for (const raw of untracked.stdout.split("\0")) {
    if (!raw) continue;
    const file = toPosix(raw);
    if (!byPath.has(file)) byPath.set(file, { path: file, status: "added" });
  }

  const files = [...byPath.values()].toSorted((a, b) => a.path.localeCompare(b.path));
  return { ok: true, base, baseSha, files };
}

const safeArgPath = (file: string): string => (file.startsWith("-") ? `./${file}` : file);

const argvCharLength = (argv: readonly string[]): number =>
  argv.reduce((sum, token) => sum + token.length + 1, 0);

function formatUnmappableReason(unmappable: readonly UnmappableFile[]): string {
  const shown = unmappable.slice(0, 3).map((item) => item.reason);
  const extra = unmappable.length - shown.length;
  return extra > 0
    ? `${shown.join("; ")} (+${extra} more unmappable file${extra === 1 ? "" : "s"})`
    : shown.join("; ");
}

function buildAffectedArgv(
  runner: AffectedRunner,
  files: readonly string[],
  baseSha: string | null,
  extraArgs: readonly string[],
): string[] {
  const safeFiles = files.map(safeArgPath);
  if (runner === "vitest") {
    const flags = [
      ...(extraArgs.includes("--run") ? [] : ["--run"]),
      ...(extraArgs.includes("--passWithNoTests") ? [] : ["--passWithNoTests"]),
    ];
    return ["vitest", "related", ...safeFiles, ...flags, ...extraArgs];
  }
  if (runner === "jest") {
    const flags = extraArgs.includes("--passWithNoTests") ? [] : ["--passWithNoTests"];
    return ["jest", "--findRelatedTests", ...safeFiles, ...flags, ...extraArgs];
  }
  const changedFlag = baseSha ? `--changed=${baseSha}` : "--changed";
  const flags = extraArgs.includes("--pass-with-no-tests") ? [] : ["--pass-with-no-tests"];
  return ["bun", "test", changedFlag, ...flags, ...extraArgs];
}

/**
 * Build the deterministic execution plan for `workit test-affected` in `cwd`.
 */
export function planTestAffected(
  cwd: string,
  options: {
    base?: string | null;
    runner?: RunnerChoice;
    extraArgs?: readonly string[];
    /** Override platform for deterministic command-line length cap tests. */
    platform?: NodeJS.Platform;
  } = {},
):
  | { ok: true; plan: AffectedPlan }
  | { ok: false; code: "invalid_input" | "unavailable"; error: string; unblock?: string } {
  const root = checkRoot(cwd);
  const choice = options.runner ?? "auto";
  const extraArgs = options.extraArgs ?? [];
  const platform = options.platform ?? process.platform;
  const config = loadCheckConfig(root);
  const detected = detectAffectedRunner(root, choice, config);
  const binDirs = collectBinDirs(root);

  const collected = collectChangedFiles(root, options.base ?? null);
  if (!collected.ok) {
    if (collected.kind === "invalid_base") {
      return {
        ok: false,
        code: "invalid_input",
        error: collected.error,
        unblock: "workit test-affected --base <branch-or-sha>",
      };
    }
    // Outside git or git diff/merge-base failed: fall back to the full suite if we have one and explain why.
    if (!detected.fullCommand) {
      return {
        ok: false,
        code: "unavailable",
        error: `${collected.error}, and no test command could be detected`,
        unblock: 'configure a "test" check in .workit/checks.json or pass --runner vitest|jest|bun',
      };
    }
    return {
      ok: true,
      plan: {
        root,
        base: options.base ?? null,
        baseSha: null,
        runner: detected.runner,
        runnerSource: detected.source,
        mode: "full",
        reason: `${collected.error}; running full test suite`,
        changedFiles: [],
        mappableFiles: [],
        unmappable: [],
        ignoredFiles: [],
        argv: appendExtraArgs(detected.fullCommand, extraArgs),
        binDirs,
      },
    };
  }

  const changedFiles = collected.files.map((entry) => entry.path);
  if (changedFiles.length === 0) {
    return {
      ok: true,
      plan: {
        root,
        base: collected.base,
        baseSha: collected.baseSha,
        runner: detected.runner,
        runnerSource: detected.source,
        mode: "none",
        reason: `no changed files against ${collected.base ?? "HEAD"}`,
        changedFiles: [],
        mappableFiles: [],
        unmappable: [],
        ignoredFiles: [],
        argv: null,
        binDirs,
      },
    };
  }

  const classified = classifyChangedFiles(collected.files, packageJestSetupFiles(root));

  if (classified.unmappable.length > 0) {
    if (!detected.fullCommand) {
      return {
        ok: false,
        code: "unavailable",
        error: `unmappable change (${formatUnmappableReason(classified.unmappable)}), and no full test command could be detected`,
        unblock: 'configure a "test" check in .workit/checks.json or pass --runner vitest|jest|bun',
      };
    }
    return {
      ok: true,
      plan: {
        root,
        base: collected.base,
        baseSha: collected.baseSha,
        runner: detected.runner,
        runnerSource: detected.source,
        mode: "full",
        reason: formatUnmappableReason(classified.unmappable),
        changedFiles,
        mappableFiles: classified.mappable,
        unmappable: classified.unmappable,
        ignoredFiles: classified.ignored,
        argv: appendExtraArgs(detected.fullCommand, extraArgs),
        binDirs,
      },
    };
  }

  if (classified.mappable.length === 0) {
    const sample = classified.ignored.slice(0, 3).join(", ");
    const more = classified.ignored.length > 3 ? ` (+${classified.ignored.length - 3} more)` : "";
    return {
      ok: true,
      plan: {
        root,
        base: collected.base,
        baseSha: collected.baseSha,
        runner: detected.runner,
        runnerSource: detected.source,
        mode: "none",
        reason: `only non-test files changed (${sample}${more})`,
        changedFiles,
        mappableFiles: [],
        unmappable: [],
        ignoredFiles: classified.ignored,
        argv: null,
        binDirs,
      },
    };
  }

  if (!detected.runner) {
    if (!detected.fullCommand) {
      return {
        ok: false,
        code: "unavailable",
        error:
          "no supported test runner detected (vitest, jest, bun) and no fallback test command is configured",
        unblock: 'configure a "test" check in .workit/checks.json or pass --runner vitest|jest|bun',
      };
    }
    const label = detected.unsupportedLabel
      ? `${detected.unsupportedLabel} does not support related-test selection`
      : "no supported related-test runner detected (vitest, jest, bun)";
    return {
      ok: true,
      plan: {
        root,
        base: collected.base,
        baseSha: collected.baseSha,
        runner: null,
        runnerSource: detected.source,
        mode: "full",
        reason: `${label}; running full test suite`,
        changedFiles,
        mappableFiles: classified.mappable,
        unmappable: [],
        ignoredFiles: classified.ignored,
        argv: appendExtraArgs(detected.fullCommand, extraArgs),
        binDirs,
      },
    };
  }

  const affectedArgv = buildAffectedArgv(
    detected.runner,
    classified.mappable,
    collected.baseSha,
    extraArgs,
  );

  // File-list runners (vitest, jest) pass every changed file on the command line:
  // fall back to the full suite before hitting Windows cmd.exe (8,191 chars) or POSIX E2BIG.
  if (detected.runner === "vitest" || detected.runner === "jest") {
    const argvLimit = platform === "win32" ? MAX_ARGV_CHARS_WIN32 : MAX_ARGV_CHARS_POSIX;
    if (argvCharLength(affectedArgv) > argvLimit) {
      const full = detected.fullCommand ?? defaultFullCommand(detected.runner);
      return {
        ok: true,
        plan: {
          root,
          base: collected.base,
          baseSha: collected.baseSha,
          runner: detected.runner,
          runnerSource: detected.source,
          mode: "full",
          reason: `${classified.mappable.length} changed modules exceed the ${argvLimit}-character command-line limit; running full test suite`,
          changedFiles,
          mappableFiles: classified.mappable,
          unmappable: [],
          ignoredFiles: classified.ignored,
          argv: appendExtraArgs(full, extraArgs),
          binDirs,
        },
      };
    }
  }

  return {
    ok: true,
    plan: {
      root,
      base: collected.base,
      baseSha: collected.baseSha,
      runner: detected.runner,
      runnerSource: detected.source,
      mode: "affected",
      reason: `${classified.mappable.length} changed module${classified.mappable.length === 1 ? "" : "s"} mapped via ${detected.runner}`,
      changedFiles,
      mappableFiles: classified.mappable,
      unmappable: [],
      ignoredFiles: classified.ignored,
      argv: affectedArgv,
      binDirs,
    },
  };
}
