#!/usr/bin/env bun
// The implementer's inner loop: run only the unit-tier test files a diff can
// affect (`workit check test-affected`). The diff is the working tree against
// its merge base with origin/main, plus untracked files. A changed test file
// runs itself; a changed source file under packages/<pkg>/src/ runs the test
// files under test/<pkg>/ named after it and every test file that imports it,
// by path alias, relative path or package name; a changed helper under test/
// runs its importers; a changed doc runs the tests that
// read docs. Anything else (root config, scripts/, bun.lock, a package's entry,
// a fixture) runs the full unit tier. The full `test` check still runs once
// before a verdict: this selection is a grep, not a proof.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { runsOn } from "./system-tests";
import { DOCS_TESTS, PACKAGING, runArgs, runLocal, tierArgs } from "./test";

type Selection =
  | { kind: "none"; note: string }
  | { kind: "full"; reason: string }
  | { kind: "some"; files: string[] };

export type CiTestPlan =
  | { mode: "full"; reason: string }
  | {
      mode: "affected";
      ubuntuTests: string[];
      portedTests: string[];
      packaging: boolean;
      reason: string;
    };

/** One test file, the module specifiers it imports, as written, and the repo docs/fixtures it names. */
type TestFile = { file: string; specifiers: string[]; docs?: string[]; fixtures?: string[] };

// Markdown elsewhere (skills, agents, templates, fixtures) is product content
// that tests read by directory: it stays unmapped and runs the full tier.
const DOC = /^(docs\/.+|(\.github\/)?[^/]+\.md|packages\/[^/]+\/README\.md|\.gitattributes)$/;
const CHANGELOG = "CHANGELOG.md";
// Native Rust files are gated by `.github/workflows/rust.yml` (`cargo test`,
// clippy, deny), not the TS suite. Shared cross-language files
// (`test/fixtures/store-dir.json`, `packages/workit-core/src/core/workit-paths.mjs`)
// stay outside this pattern so their TS tests still run.
const RUST_ONLY =
  /^(crates\/.+|\.cargo\/.+|Cargo\.toml|Cargo\.lock|deny\.toml|rust-toolchain\.toml|\.github\/workflows\/rust\.yml)$/;
const GITATTRIBUTES_PATH = /(^|\/)(testdata|fixtures)\/|\.(golden|snap)$/;
const GITATTRIBUTES_TEST = "test/workit-core/gitattributes.test.ts";

const SOURCE = /\.(ts|tsx|mts|mjs|js)$/;
const TEST = /\.test\.(ts|tsx)$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /(?:^|[^\w.$])(?:import|require)\s*\(\s*(?!["'])/u;
const PACKAGE_ENTRY =
  /^packages\/[^/]+\/(?:src\/(?:(?:.+\/)?index\.[^/]+|core\.ts|main\.ts|plugin\.ts|hook\.ts|run\.ts)|hooks\/[^/]+\.ts|scripts\/build\.ts)$/;

/** The module specifiers a source text imports, re-exports or requires. */
export function importSpecifiers(text: string): string[] {
  return [...text.matchAll(SPECIFIER)].map((match) => match[1]);
}

/** Whether `text` contains a non-literal dynamic `import(...)` or `require(...)` outside comments. */
export function hasDynamicImport(text: string): boolean {
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
  return DYNAMIC_IMPORT.test(withoutComments);
}

const DOC_PATH = /docs\/[\w./-]+\.\w+|\.gitattributes/g;
// Fixture repos write a README.md or CHANGELOG.md of their own, so a root file
// counts only where it is joined to this repo's root.
const ROOT_DOC = /\b(?:REPO_ROOT|repoRoot|ROOT)\s*,\s*["']([^"'/]+\.md)["']/g;
const FIXTURE_PATH = /(?:test\/|\.\.\/)+fixtures\/([\w./-]+)/g;
const FIXTURE_JOIN = /["']fixtures["']\s*,\s*["']([\w./-]+)["']/g;

const trimSlashes = (value: string): string => value.replace(/\/+$/u, "");

/** The repo docs a source text names: paths under docs/, .gitattributes, and root Markdown it reads. */
export function namedDocs(text: string): string[] {
  return [
    ...[...text.matchAll(DOC_PATH)].map((match) => match[0]),
    ...[...text.matchAll(ROOT_DOC)].map((match) => match[1]),
  ];
}

/** The repo fixture paths (under test/fixtures/) a source text names. */
export function namedFixtures(text: string): string[] {
  return [
    ...[...text.matchAll(FIXTURE_PATH)].map((match) => trimSlashes(match[1])),
    ...[...text.matchAll(FIXTURE_JOIN)].map((match) => trimSlashes(match[1])),
  ]
    .filter(Boolean)
    .map((rel) => `test/fixtures/${rel}`);
}

const isPackaging = (file: string): boolean =>
  PACKAGING.some((pattern) =>
    pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : file === pattern,
  );

const stripExt = (file: string): string => file.replace(SOURCE, "");

/** Reverse-import graph across workspace source modules and test files. */
export type ImportGraph = {
  filesByKey: ReadonlyMap<string, string>;
  importers: ReadonlyMap<string, ReadonlySet<string>>;
  dynamicImporters: ReadonlySet<string>;
  unresolvableImporters: ReadonlyMap<string, string>;
};

export type ModuleSource = {
  file: string;
  specifiers: readonly string[];
  dynamicImport?: boolean;
};

/** A specifier resolved to a repo-relative path without extension; null for an external module. */
function resolveSpecifier(
  specifier: string,
  from: string,
  packageDirs: ReadonlyMap<string, string>,
  packageEntries: ReadonlyMap<string, string> = new Map(),
): string | null {
  const exactEntry = packageEntries.get(specifier);
  if (exactEntry) return exactEntry;
  if (specifier.startsWith("@/")) return stripExt(specifier.slice(2));
  if (specifier.startsWith(".")) {
    return stripExt(path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier)));
  }
  for (const [name, dir] of packageDirs) {
    if (specifier === name) return `${dir}/src/index`;
    if (specifier.startsWith(`${name}/`)) {
      return stripExt(`${dir}/${specifier.slice(name.length + 1)}`);
    }
  }
  return null;
}

const isInternalSpecifier = (
  specifier: string,
  packageDirs: ReadonlyMap<string, string>,
): boolean => {
  if (specifier.startsWith("@/") || specifier.startsWith(".")) return true;
  for (const name of packageDirs.keys()) {
    if (specifier === name || specifier.startsWith(`${name}/`)) return true;
  }
  return false;
};

const isNonSourceAsset = (specifier: string): boolean =>
  /\.(json|md|txt|sql|toml|yml|yaml|css|sh)$/u.test(specifier);

/** Builds a reverse-import graph from parsed module descriptors. */
export function buildGraphFromModules(
  modules: readonly ModuleSource[],
  packageDirs: ReadonlyMap<string, string>,
  packageEntries: ReadonlyMap<string, string> = new Map(),
): ImportGraph {
  const filesByKey = new Map<string, string>();
  for (const mod of modules) filesByKey.set(stripExt(mod.file), mod.file);
  const importers = new Map<string, Set<string>>();
  const dynamicImporters = new Set<string>();
  const unresolvableImporters = new Map<string, string>();
  for (const mod of modules) {
    const key = stripExt(mod.file);
    if (mod.dynamicImport) dynamicImporters.add(key);
    for (const specifier of mod.specifiers) {
      if (!isInternalSpecifier(specifier, packageDirs) || isNonSourceAsset(specifier)) continue;
      const raw = resolveSpecifier(specifier, mod.file, packageDirs, packageEntries);
      const target =
        raw && filesByKey.has(raw)
          ? raw
          : raw && filesByKey.has(`${raw}/index`)
            ? `${raw}/index`
            : raw && filesByKey.has(raw.replace(/\/src\/index$/, "/src/core"))
              ? raw.replace(/\/src\/index$/, "/src/core")
              : null;
      if (!target) {
        if (mod.file.startsWith("packages/")) unresolvableImporters.set(key, specifier);
        continue;
      }
      let set = importers.get(target);
      if (!set) {
        set = new Set<string>();
        importers.set(target, set);
      }
      set.add(key);
    }
  }
  return { filesByKey, importers, dynamicImporters, unresolvableImporters };
}

/**
 * Whether a test file mirrors a source module (repo-relative, no extension):
 * for packages/<pkg>/src/<dir>/<stem>, any test under test/<pkg>/<dir>/ when
 * <dir> is not empty, and test/<pkg>/**\/<stem>[-*].test.ts anywhere.
 */
function mirrors(test: string, target: string): boolean {
  const match = /^packages\/([^/]+)\/src\/(.+)$/.exec(target);
  if (!match) return false;
  const [, pkg = "", rel = ""] = match;
  const dir = path.posix.dirname(rel);
  if (dir !== "." && test.startsWith(`test/${pkg}/${dir}/`)) return true;
  const stem = path.posix.basename(rel);
  const name = path.posix.basename(test).replace(TEST, "");
  return test.startsWith(`test/${pkg}/`) && (name === stem || name.startsWith(`${stem}-`));
}

/** Why a changed file cannot be mapped to test files; null when it can. */
function unmappable(file: string): string | null {
  const source = /^packages\/[^/]+\/src\/(.+)$/.exec(file);
  if (source) {
    if (!SOURCE.test(file)) return `${file} is not a source module`;
    // A barrel is imported as its directory; core.ts is @workit-dev/core itself.
    if (/(^|\/)index\.[^/]+$|^core\.ts$/.test(source[1])) {
      return `${file} is a package entry`;
    }
    return null;
  }
  if (file.startsWith("test/") && SOURCE.test(file)) return null;
  return `${file} is outside packages/*/src and test/`;
}

type DetailedSelection =
  | { kind: "full"; reason: string }
  | { kind: "none"; note: string }
  | {
      kind: "selected";
      unit: string[];
      packaging: string[];
      docs: string[];
      rustOnly: boolean;
      touchedEntry: boolean;
    };

const matchesFixture = (file: string, entry: string): boolean => {
  const normalized = trimSlashes(entry);
  return file === normalized || file.startsWith(`${normalized}/`);
};

function transitiveDependents(
  file: string,
  graph: ImportGraph,
): { tests: string[]; touchedEntry: boolean; dynamicReason: string | null } {
  const start = stripExt(file);
  const visited = new Set<string>([start]);
  const queue = [start];
  const tests: string[] = [];
  let touchedEntry = false;
  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentFile = graph.filesByKey.get(current);
    if (currentFile) {
      if (currentFile.startsWith("packages/")) {
        if (graph.dynamicImporters.has(current)) {
          return {
            tests,
            touchedEntry,
            dynamicReason: `${currentFile} uses a dynamic import`,
          };
        }
        const unresolved = graph.unresolvableImporters.get(current);
        if (unresolved) {
          return {
            tests,
            touchedEntry,
            dynamicReason: `${currentFile} has unresolvable import ${unresolved}`,
          };
        }
        if (PACKAGE_ENTRY.test(currentFile)) touchedEntry = true;
      }
      if (TEST.test(currentFile)) tests.push(currentFile);
    }
    for (const next of graph.importers.get(current) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return { tests, touchedEntry, dynamicReason: null };
}

function classifyChanged(
  changed: readonly string[],
  testFiles: readonly TestFile[],
  packageDirs: ReadonlyMap<string, string>,
  graph?: ImportGraph,
): DetailedSelection {
  if (changed.length === 0) return { kind: "none", note: "no changed file" };
  const known = new Set(testFiles.map((test) => test.file));
  const selected = new Set<string>();
  const docs = new Set<string>();
  let sawRust = false;
  let touchedEntry = false;
  // Nearly every change adds a changelog entry, so next to other files it selects nothing.
  const others = changed.filter((file) => file !== CHANGELOG);
  for (const file of others.length > 0 ? others : changed) {
    if (DOC.test(file)) {
      for (const test of DOCS_TESTS) if (known.has(test)) docs.add(test);
      for (const test of testFiles) if (test.docs?.includes(file)) selected.add(test.file);
      continue;
    }
    if (RUST_ONLY.test(file)) {
      sawRust = true;
      if (GITATTRIBUTES_PATH.test(file) && known.has(GITATTRIBUTES_TEST)) {
        selected.add(GITATTRIBUTES_TEST);
      }
      continue;
    }
    if (file.startsWith("test/fixtures/") && !SOURCE.test(file)) {
      const hits = testFiles.filter((test) =>
        test.fixtures?.some((entry) => matchesFixture(file, entry)),
      );
      if (hits.length > 0) {
        for (const test of hits) selected.add(test.file);
        if (known.has(GITATTRIBUTES_TEST)) selected.add(GITATTRIBUTES_TEST);
        continue;
      }
    }
    const reason = unmappable(file);
    if (reason) return { kind: "full", reason };
    if (TEST.test(file)) {
      // A deleted test file has nothing left to run.
      if (known.has(file)) selected.add(file);
      continue;
    }
    const target = stripExt(file);
    const directHits = testFiles.filter(
      (test) =>
        mirrors(test.file, target) ||
        test.specifiers.some(
          (specifier) => resolveSpecifier(specifier, test.file, packageDirs) === target,
        ),
    );
    const hitFiles = new Set<string>(directHits.map((test) => test.file));
    if (graph) {
      const closure = transitiveDependents(file, graph);
      if (closure.dynamicReason) return { kind: "full", reason: closure.dynamicReason };
      if (closure.touchedEntry) touchedEntry = true;
      for (const test of closure.tests) if (known.has(test)) hitFiles.add(test);
    }
    if (hitFiles.size === 0) {
      return { kind: "full", reason: `no test file mirrors or imports ${file}` };
    }
    for (const test of hitFiles) selected.add(test);
  }
  const unit = [...selected].filter((file) => !isPackaging(file));
  const packaging = [...selected].filter((file) => isPackaging(file));
  return {
    kind: "selected",
    unit: unit.toSorted(),
    packaging: packaging.toSorted(),
    docs: [...docs].toSorted(),
    rustOnly: sawRust && unit.length === 0 && packaging.length === 0 && docs.size === 0,
    touchedEntry,
  };
}

/**
 * The unit-tier test files a set of changed repo-relative paths can affect.
 * `testFiles` lists every test file with its imports; `packageDirs` maps a
 * workspace package name to its directory; optional `graph` expands imports
 * transitively across `packages/` and `test/` helpers.
 */
export function selectTests(
  changed: readonly string[],
  testFiles: readonly TestFile[],
  packageDirs: ReadonlyMap<string, string>,
  graph?: ImportGraph,
): Selection {
  const result = classifyChanged(changed, testFiles, packageDirs, graph);
  if (result.kind !== "selected") return result;
  const files = [...new Set([...result.unit, ...result.docs])].toSorted();
  if (files.length > 0) return { kind: "some", files };
  if (result.rustOnly) {
    return {
      kind: "none",
      note: "only Rust files changed (tested by cargo test / rust.yml)",
    };
  }
  return {
    kind: "none",
    note: "the changed files map only to packaging tests (`workit check packaging`)",
  };
}

const MAX_AFFECTED_UBUNTU_FILES = 60;
const MAX_AFFECTED_PORTED_FILES = 25;
const MAX_AFFECTED_UBUNTU_MS = 120_000;
const MAX_AFFECTED_WINDOWS_MS = 120_000;
const DEFAULT_UBUNTU_MS = 5_000;
const DEFAULT_WINDOWS_MS = 10_000;

type CiTimings = {
  ubuntu: Readonly<Record<string, number>>;
  windows: Readonly<Record<string, number>>;
};

const sumMs = (
  files: readonly string[],
  timings: Readonly<Record<string, number>>,
  fallbackMs: number,
): number => files.reduce((sum, file) => sum + (timings[file] ?? fallbackMs), 0);

/**
 * Plans PR CI execution: runs only affected tests on single runners when the
 * diff maps cleanly through the transitive reverse-import graph and fits within
 * the fast PR budget, otherwise falls back to the full sharded suite.
 */
export function planCiTests(
  changed: readonly string[],
  testFiles: readonly TestFile[],
  packageDirs: ReadonlyMap<string, string>,
  timings: CiTimings = { ubuntu: {}, windows: {} },
  graph?: ImportGraph,
): CiTestPlan {
  const result = classifyChanged(changed, testFiles, packageDirs, graph);
  if (result.kind === "full") return { mode: "full", reason: result.reason };
  if (result.kind === "none") {
    return {
      mode: "affected",
      ubuntuTests: [],
      portedTests: [],
      packaging: false,
      reason: result.note,
    };
  }
  const ubuntuTests = [...new Set([...result.unit, ...result.docs])].toSorted();
  const portedTests = [...new Set([...result.unit, ...result.packaging, ...result.docs])]
    .filter((file) => runsOn("macos", file) || runsOn("windows", file))
    .toSorted();
  const packaging = result.packaging.length > 0 || result.touchedEntry;
  if (ubuntuTests.length > MAX_AFFECTED_UBUNTU_FILES) {
    return {
      mode: "full",
      reason: `${ubuntuTests.length} affected ubuntu tests exceed single-runner cap (${MAX_AFFECTED_UBUNTU_FILES})`,
    };
  }
  if (portedTests.length > MAX_AFFECTED_PORTED_FILES) {
    return {
      mode: "full",
      reason: `${portedTests.length} affected ported tests exceed single-runner cap (${MAX_AFFECTED_PORTED_FILES})`,
    };
  }
  const ubuntuMs = sumMs(ubuntuTests, timings.ubuntu, DEFAULT_UBUNTU_MS);
  if (ubuntuTests.length > 1 && ubuntuMs > MAX_AFFECTED_UBUNTU_MS) {
    return {
      mode: "full",
      reason: `${Math.round(ubuntuMs / 1000)}s estimated ubuntu tests exceed single-runner cap`,
    };
  }
  const windowsMs = sumMs(portedTests, timings.windows, DEFAULT_WINDOWS_MS);
  if (portedTests.length > 1 && windowsMs > MAX_AFFECTED_WINDOWS_MS) {
    return {
      mode: "full",
      reason: `${Math.round(windowsMs / 1000)}s estimated windows tests exceed single-runner cap`,
    };
  }
  const reason = result.rustOnly
    ? "only Rust files changed (tested by rust.yml)"
    : `${ubuntuTests.length} ubuntu, ${portedTests.length} ported, packaging=${packaging}`;
  return { mode: "affected", ubuntuTests, portedTests, packaging, reason };
}

const git = (root: string, args: string[]): string | null => {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  return result.status === 0 ? result.stdout : null;
};

const lines = (text: string): string[] => text.split("\n").filter(Boolean);

/** Changed paths against the merge base with `against`, untracked included; a string is why none could be read. */
function changedFiles(root: string, against: string): string[] | string {
  const base = git(root, ["merge-base", against, "HEAD"])?.trim();
  if (!base) return `no merge base with ${against}`;
  const diff = git(root, ["diff", "--name-only", base]);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"]);
  if (diff === null || untracked === null) return "git could not list the changed files";
  return [...new Set([...lines(diff), ...lines(untracked)])].toSorted();
}

/** Local helper sources under test/ imported by `file`. */
function helperTextsOf(root: string, file: string, specifiers: readonly string[]): string[] {
  return specifiers.flatMap((specifier) => {
    const target = resolveSpecifier(specifier, file, new Map());
    const helper = path.join(root, `${target}.ts`);
    return target?.startsWith("test/") && existsSync(helper) ? [readFileSync(helper, "utf8")] : [];
  });
}

export function listTests(root: string, dir: string): TestFile[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : listTests(root, file);
    if (!TEST.test(entry.name)) return [];
    const text = readFileSync(path.join(root, file), "utf8");
    const specifiers = importSpecifiers(text);
    const texts = [text, ...helperTextsOf(root, file, specifiers)];
    return [
      {
        file,
        specifiers,
        docs: [...new Set(texts.flatMap(namedDocs))],
        fixtures: [...new Set(texts.flatMap(namedFixtures))],
      },
    ];
  });
}

export function workspacePackages(root: string): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const name of readdirSync(path.join(root, "packages"))) {
    const manifest = path.join(root, "packages", name, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
    if (pkg.name) dirs.set(pkg.name, `packages/${name}`);
  }
  return dirs;
}

function workspacePackageEntries(
  root: string,
  packageDirs: ReadonlyMap<string, string>,
): Map<string, string> {
  const entries = new Map<string, string>();
  const toSourceKey = (dir: string, target: string): string => {
    const clean = stripExt(path.posix.normalize(path.posix.join(dir, target)));
    const distMatch = /^(packages\/[^/]+)\/dist\/(.+)$/.exec(clean);
    if (distMatch) {
      const srcCandidate = `${distMatch[1]}/src/${distMatch[2]}`;
      for (const ext of [".ts", ".tsx", ".mts", ".mjs", ".js"]) {
        if (existsSync(path.join(root, `${srcCandidate}${ext}`))) return srcCandidate;
      }
    }
    return clean;
  };
  for (const [name, dir] of packageDirs) {
    const manifest = path.join(root, dir, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
      main?: string;
      exports?: Record<string, string>;
    };
    if (typeof pkg.main === "string") entries.set(name, toSourceKey(dir, pkg.main));
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      if (typeof target !== "string" || subpath.includes("*")) continue;
      if (subpath === ".") entries.set(name, toSourceKey(dir, target));
      else if (subpath.startsWith("./")) {
        entries.set(`${name}/${subpath.slice(2)}`, toSourceKey(dir, target));
      }
    }
  }
  return entries;
}

function walkSourceFiles(root: string, dir: string): string[] {
  const full = path.join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "dist") return [];
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return walkSourceFiles(root, rel);
    return SOURCE.test(entry.name) ? [rel] : [];
  });
}

/** Builds the repo's reverse-import graph across all `packages/` and `test/` modules. */
export function buildImportGraph(
  root: string,
  packageDirs: ReadonlyMap<string, string> = workspacePackages(root),
): ImportGraph {
  const files = [...walkSourceFiles(root, "packages"), ...walkSourceFiles(root, "test")];
  const modules: ModuleSource[] = files.map((file) => {
    const text = readFileSync(path.join(root, file), "utf8");
    return {
      file,
      specifiers: importSpecifiers(text),
      dynamicImport: file.startsWith("packages/") && hasDynamicImport(text),
    };
  });
  return buildGraphFromModules(modules, packageDirs, workspacePackageEntries(root, packageDirs));
}

const loadTimings = (root: string, leg: "ubuntu" | "windows"): Record<string, number> => {
  const file = path.join(root, `test/timings/${leg}.json`);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { files?: Record<string, number> };
    return parsed.files ?? {};
  } catch {
    return {};
  }
};

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  const args = process.argv.slice(2);
  if (args[0] === "--ci-plan") {
    const base = args[1] ?? "HEAD^1";
    const head = args[2] ?? "HEAD";
    const diff = git(root, ["diff", "--no-renames", "--name-only", base, head]);
    const tests = listTests(root, "test");
    const packages = workspacePackages(root);
    const graph = buildImportGraph(root, packages);
    const plan: CiTestPlan =
      diff === null
        ? { mode: "full", reason: `git diff ${base} ${head} failed` }
        : planCiTests(
            lines(diff),
            tests,
            packages,
            {
              ubuntu: loadTimings(root, "ubuntu"),
              windows: loadTimings(root, "windows"),
            },
            graph,
          );
    const out =
      plan.mode === "full"
        ? { test_mode: "full", ubuntu_tests: "[]", ported_tests: "[]", packaging: "true" }
        : {
            test_mode: "affected",
            ubuntu_tests: JSON.stringify(plan.ubuntuTests),
            ported_tests: JSON.stringify(plan.portedTests),
            packaging: String(plan.packaging),
          };
    console.log(`test-affected ci-plan: mode=${plan.mode}: ${plan.reason}`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `${Object.entries(out)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n")}\n`,
      );
    }
    process.exit(0);
  }
  // `--base=<ref>` diffs against another ref (a stacked branch's parent);
  // every other argument passes through to `bun test`.
  const against = args.find((arg) => arg.startsWith("--base="))?.slice(7) ?? "origin/main";
  const rest = args.filter((arg) => !arg.startsWith("--base="));
  const changed = changedFiles(root, against);
  const tests = listTests(root, "test");
  const selection: Selection =
    typeof changed === "string"
      ? { kind: "full", reason: changed }
      : selectTests(changed, tests, workspacePackages(root));
  if (selection.kind === "none") {
    console.log(`test-affected: nothing to run against ${against}: ${selection.note}.`);
    process.exit(0);
  }
  if (selection.kind === "full") {
    console.log(`test-affected: running the full unit tier: ${selection.reason}.`);
    process.exit(runLocal(rest, (workers) => tierArgs("unit", rest, workers)));
  }
  console.log(
    `test-affected: ${selection.files.length} of ${tests.length} test files selected for ${changed.length} changed files.`,
  );
  const files = selection.files.map((file) => `./${file}`);
  process.exit(runLocal(rest, (workers) => runArgs(files, rest, workers), files.length));
}
