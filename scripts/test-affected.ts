#!/usr/bin/env bun
// The implementer's inner loop: run only the unit-tier test files a diff can
// affect (`workit check test-affected`). The diff is the working tree against
// its merge base with origin/main, plus untracked files. A changed test file
// runs itself; a changed source file under packages/<pkg>/src/ runs the test
// files under test/<pkg>/ named after it and every test file that imports it,
// by path alias, relative path or package name; a changed helper under test/
// runs its importers. Anything else (root config, scripts/, bun.lock, a
// package's entry, a fixture) runs the full unit tier. The full `test` check
// still runs once before a verdict: this selection is a grep, not a proof.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { PACKAGING, bunTest, runArgs, tierArgs } from "./test";

type Selection =
  | { kind: "none"; note: string }
  | { kind: "full"; reason: string }
  | { kind: "some"; files: string[] };

/** One test file and the module specifiers it imports, as written. */
type TestFile = { file: string; specifiers: string[] };

const SOURCE = /\.(ts|tsx|mts|mjs|js)$/;
const TEST = /\.test\.(ts|tsx)$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

/** The module specifiers a source text imports, re-exports or requires. */
export function importSpecifiers(text: string): string[] {
  return [...text.matchAll(SPECIFIER)].map((match) => match[1]);
}

const isPackaging = (file: string): boolean =>
  PACKAGING.some((pattern) =>
    pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : file === pattern,
  );

const stripExt = (file: string): string => file.replace(SOURCE, "");

/** A specifier resolved to a repo-relative path without extension; null for an external module. */
function resolveSpecifier(
  specifier: string,
  from: string,
  packageDirs: ReadonlyMap<string, string>,
): string | null {
  if (specifier.startsWith("@/")) return stripExt(specifier.slice(2));
  if (specifier.startsWith(".")) {
    return stripExt(path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier)));
  }
  for (const [name, dir] of packageDirs) {
    if (specifier.startsWith(`${name}/`)) {
      return stripExt(`${dir}/${specifier.slice(name.length + 1)}`);
    }
  }
  return null;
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

/**
 * The unit-tier test files a set of changed repo-relative paths can affect.
 * `testFiles` lists every test file with its imports; `packageDirs` maps a
 * workspace package name to its directory.
 */
export function selectTests(
  changed: readonly string[],
  testFiles: readonly TestFile[],
  packageDirs: ReadonlyMap<string, string>,
): Selection {
  if (changed.length === 0) return { kind: "none", note: "no changed file" };
  const known = new Set(testFiles.map((test) => test.file));
  const selected = new Set<string>();
  for (const file of changed) {
    const reason = unmappable(file);
    if (reason) return { kind: "full", reason };
    if (TEST.test(file)) {
      // A deleted test file has nothing left to run.
      if (known.has(file)) selected.add(file);
      continue;
    }
    const target = stripExt(file);
    const hits = testFiles.filter(
      (test) =>
        mirrors(test.file, target) ||
        test.specifiers.some(
          (specifier) => resolveSpecifier(specifier, test.file, packageDirs) === target,
        ),
    );
    if (hits.length === 0) {
      return { kind: "full", reason: `no test file mirrors or imports ${file}` };
    }
    for (const test of hits) selected.add(test.file);
  }
  const files = [...selected].filter((file) => !isPackaging(file)).toSorted();
  return files.length === 0
    ? {
        kind: "none",
        note: "the changed files map only to packaging tests (`workit check packaging`)",
      }
    : { kind: "some", files };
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

export function listTests(root: string, dir: string): TestFile[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : listTests(root, file);
    if (!TEST.test(entry.name)) return [];
    return [{ file, specifiers: importSpecifiers(readFileSync(path.join(root, file), "utf8")) }];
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

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  // `--base=<ref>` diffs against another ref (a stacked branch's parent);
  // every other argument passes through to `bun test`.
  const args = process.argv.slice(2);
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
    process.exit(bunTest(tierArgs("unit", rest)));
  }
  console.log(
    `test-affected: ${selection.files.length} of ${tests.length} test files selected for ${changed.length} changed files.`,
  );
  process.exit(
    bunTest(
      runArgs(
        selection.files.map((file) => `./${file}`),
        rest,
      ),
    ),
  );
}
