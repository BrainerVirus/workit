import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { failingFiles } from "@/packages/workit-core/src/check-report";
import { rerunCommand, rerunFailures } from "@/packages/workit-core/src/check-rerun";
import type { CheckRun } from "@/packages/workit-core/src/checks";

// What `workit check` reads from a red test run and the command it reruns
// (#1223). The outputs are copied from Bun 1.4.5, Vitest 5.1, Jest,
// Node 22/24 and pytest 9.2, cut to the lines around each failure.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repo = (files: string[], manifest?: unknown): string => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-rerun-")));
  dirs.push(root);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "");
  }
  if (manifest) writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
  return root;
};

const E = "\u001b[";
const BUN_COLOR = `${E}0m${E}1mbun test ${E}0m${E}2mv1.4.5 (a7733435c)${E}0m
${E}0m
t/a.test.ts:
${E}0m${E}31merror${E}0m${E}2m:${E}0m ${E}1m${E}2mexpect(${E}0m${E}31mreceived${E}0m${E}2m).${E}0mtoBe
${E}0m${E}31m✗${E}0m${E}0m${E}1m adds${E}0m ${E}0m${E}2m[0.16ms${E}0m${E}2m]${E}0m
${E}0m${E}32m✓${E}0m${E}0m${E}1m fine${E}0m
${E}0m
t/c.test.ts:
${E}0m
${E}1m${E}2m#${E}0m ${E}31m${E}1mUnhandled error${E}0m${E}2m between tests${E}0m
${E}2m-------------------------------${E}0m
${E}0m${E}31merror${E}0m${E}2m:${E}0m ${E}1mboom at load${E}0m
${E}2m-------------------------------${E}0m

${E}0m
t/b.test.ts:
${E}0m${E}32m✓${E}0m${E}0m${E}1m ok${E}0m

${E}0m${E}32m 2 pass${E}0m
${E}0m${E}31m 2 fail${E}0m
 ${E}0m${E}31m1 error${E}0m
 1 expect() calls
Ran 4 tests across 3 files. ${E}0m${E}2m[${E}1m3.00ms${E}0m${E}2m]${E}0m
`;
const BUN_CRASH = `bun test v1.4.5 (a7733435c) 2x PARALLEL

t/a.test.ts:
error: expect(received).toBe(expected)
(fail) f [0.20ms]

t/c.test.ts:
✗ t/c.test.ts (worker crashed: SIGKILL)

t/b.test.ts:
(pass) late [0.09ms]

 1 pass
 2 fail
 1 expect() calls
Ran 3 tests across 3 files. [26.00ms]
`;
const BUN_ACTIONS = `::group::t/a.test.ts:
error: expect(received).toBe(expected)
::error file=t/a.test.ts,line=2,col=32,title=error: expect(received).toBe(expected)::Expected: 2
(fail) adds [0.28ms]
::endgroup::
::group::t/c.test.ts:

# Unhandled error between tests
-------------------------------

::group::t/b.test.ts:
(pass) ok [0.01ms]
::endgroup::

 1 pass
 2 fail
Ran 3 tests across 3 files. [6.00ms]
`;
const VITEST_COLOR = `${E}41m${E}1m FAIL ${E}22m${E}49m t/c.test.ts${E}2m [ t/c.test.ts ]${E}22m
${E}31m${E}1mError${E}22m: load${E}39m
${E}31m⎯⎯⎯⎯⎯⎯⎯${E}39m${E}1m${E}41m Failed Tests 1 ${E}49m${E}22m${E}31m⎯⎯⎯⎯⎯⎯⎯${E}39m

${E}41m${E}1m FAIL ${E}22m${E}49m t/a.test.ts${E}2m > ${E}22madds
${E}31m${E}1mAssertionError${E}22m: expected 1 to be 2 // Object.is equality${E}39m

${E}2m Test Files ${E}22m ${E}1m${E}31m2 failed${E}39m${E}22m${E}2m | ${E}22m${E}1m${E}32m1 passed${E}39m${E}22m${E}90m (3)${E}39m
${E}2m      Tests ${E}22m ${E}1m${E}31m1 failed${E}39m${E}22m${E}2m | ${E}22m${E}1m${E}32m1 passed${E}39m${E}22m${E}90m (2)${E}39m
${E}2m   Start at ${E}22m 22:46:04
`;
const BADGE = `${E}30m${E}42m unit ${E}49m${E}39m `;
const VITEST_PROJECT = VITEST_COLOR.replaceAll(
  `FAIL ${E}22m${E}49m `,
  `FAIL ${E}22m${E}49m ${BADGE}`,
);
const JEST_COLOR = `${E}0m${E}7m${E}1m${E}31m FAIL ${E}39m${E}22m${E}27m${E}0m ${E}2mt/${E}22m${E}1mc.test.ts${E}22m
  ${E}1m● ${E}22mTest suite failed to run

${E}0m${E}7m${E}1m${E}31m FAIL ${E}39m${E}22m${E}27m${E}0m ${E}2mt/${E}22m${E}1ma.test.ts${E}22m
${E}1m${E}31m  ${E}1m● ${E}22m${E}1madds${E}39m${E}22m

${E}1mTest Suites: ${E}22m${E}1m${E}31m2 failed${E}39m${E}22m, ${E}1m${E}32m1 passed${E}39m${E}22m, 3 total
${E}1mTests:       ${E}22m${E}1m${E}31m1 failed${E}39m${E}22m, ${E}1m${E}32m1 passed${E}39m${E}22m, 2 total
${E}1mSnapshots:   ${E}22m0 total
`;
const NODE_SPEC = `${E}31m✖ adds ${E}90m(0.739112ms)${E}39m${E}39m
${E}32m✔ ok ${E}90m(0.391918ms)${E}39m${E}39m
${E}31m✖ t/c.test.ts ${E}90m(30.673492ms)${E}39m${E}39m
${E}34mℹ tests 3${E}39m
${E}34mℹ pass 1${E}39m
${E}34mℹ fail 2${E}39m
${E}34mℹ cancelled 0${E}39m

${E}31m✖ failing tests:${E}39m

test at t/a.test.ts:3:1
${E}31m✖ adds ${E}90m(0.739112ms)${E}39m${E}39m

test at t/c.test.ts:1:1
${E}31m✖ t/c.test.ts ${E}90m(30.673492ms)${E}39m${E}39m
`;
const nodeTap = (root: string) => `TAP version 13
# Subtest: adds
not ok 1 - adds
  ---
  type: 'test'
  location: '${root}/t/a.test.ts:3:1'
  failureType: 'testCodeFailure'
  ...
# Subtest: t/c.test.ts
not ok 2 - t/c.test.ts
  ---
  location: '${root}/t/c.test.ts:1:1'
  ...
ok 3 - ok
1..3
# tests 3
# pass 1
# fail 2
# cancelled 0
`;
const PYTEST_COLOR = `${E}36m${E}1m=========================== short test summary info ============================${E}0m
${E}31mFAILED${E}0m t/test_a.py::${E}1mtest_adds${E}0m - assert 1 == 2
${E}31mERROR${E}0m t/test_c.py - RuntimeError: load
${E}31m===================== ${E}31m${E}1m1 failed${E}0m, ${E}32m2 passed${E}0m, ${E}31m${E}1m1 error${E}0m${E}31m in 0.04s${E}0m${E}31m =====================${E}0m
`;
const FILES = ["t/a.test.ts", "t/b.test.ts", "t/c.test.ts", "t/test_a.py", "t/test_c.py"];
const JS = ["t/a.test.ts", "t/c.test.ts"];

test("Given real reporter output with colours, When it is read, Then each runner's failing files are named", () => {
  const root = repo(FILES);
  const outputs: Array<[string, string, string[]]> = [
    ["bun", BUN_COLOR, JS],
    ["bun", BUN_CRASH, JS],
    ["bun", BUN_ACTIONS, JS],
    ["vitest", VITEST_COLOR, JS],
    ["vitest", VITEST_PROJECT, JS],
    ["vitest", VITEST_PROJECT.replaceAll(BADGE, "|unit| "), JS],
    ["jest", JEST_COLOR, JS],
    ["node", NODE_SPEC, JS],
    ["node", nodeTap(root), JS],
    ["pytest", PYTEST_COLOR, ["t/test_a.py", "t/test_c.py"]],
  ];
  for (const [runner, log, files] of outputs)
    expect(failingFiles(log, root) as unknown).toEqual({ runner, files });
});

test("Given a helper, a missing file, two runners or a linter, When the output is read, Then none is named as a failing file", () => {
  const root = repo([...FILES, "t/helper.js"]);
  const named = (log: string) => failingFiles(log, root)?.files ?? null;
  expect(named(NODE_SPEC.replace("at t/a.test.ts", "at t/helper.js"))).toEqual(["t/c.test.ts"]);
  expect(named(BUN_CRASH.replaceAll("t/c.test.ts", "t/gone.test.ts"))).toEqual(["t/a.test.ts"]);
  expect(named(BUN_CRASH + JEST_COLOR)).toBeNull();
  expect(named("a.ts:1:7: error no-unused-vars\nFound 1 error.\n")).toBeNull();
});

/** The rerun of `t/a.x` for `command`, as one string. */
const rerunOf = (command: string, runner: Parameters<typeof rerunCommand>[2], root: string) =>
  rerunCommand(command.split(" "), root, runner, ["t/a.x"])?.argv.join(" ") ?? null;

test("Given how repositories start their tests, When the failing file is rerun, Then its targets are replaced, its flags kept, and it runs once", () => {
  const scripts = {
    test: "NODE_ENV=test jest --config j.json src",
    unit: "tsc --noEmit && vitest --dir t",
    node: "node --test t/*.test.js",
    wrapped: "bun scripts/test.ts unit",
  };
  const root = repo([], { scripts });
  const jest = "--coverage=false --reporters=default --runTestsByPath ./t/a.x";
  const vitest = "--coverage.enabled=false --reporter=default t/a.x";
  expect(rerunOf("bun test --timeout 900 t/b.x", "bun", root)).toBe(
    "bun test --timeout 900 ./t/a.x",
  );
  expect(rerunOf("bun run wrapped", "bun", root)).toBe("bun scripts/test.ts unit ./t/a.x");
  expect(rerunOf("npm test", "jest", root)).toBe(`jest --config j.json ${jest}`);
  expect(rerunCommand(["npm", "test"], root, "jest", ["a"])?.env).toEqual({ NODE_ENV: "test" });
  expect(rerunOf("pnpm run unit", "vitest", root)).toBe(`vitest run --dir t ${vitest}`);
  expect(rerunOf("npx vitest run --shard=1/3 --reporter dot t", "vitest", root)).toBe(
    `npx vitest run ${vitest}`,
  );
  expect(rerunOf("npm run node", "node", root)).toBe("node --test ./t/a.x");
  expect(rerunOf("uv run python -m pytest -k fast tests", "pytest", root)).toBe(
    "uv run python -m pytest -k fast ./t/a.x",
  );
});

test("Given a workspace flag, a watch flag, coverage or report files, or two runners, When a check fails, Then there is no rerun command", () => {
  const scripts = { test: "vitest", two: "jest -c a.json && jest -c b.json" };
  const root = repo([], { scripts });
  for (const command of [
    "npm test -w a",
    "npm test --workspace=a",
    "npm --prefix a test",
    "pnpm test --filter a",
    "yarn workspace a test",
    "npm test -- --watch",
    "npx vitest -w",
    "npx vitest run --coverage",
    "npx vitest run --outputFile=out.xml",
  ])
    expect([command, rerunOf(command, "vitest", root)]).toEqual([command, null]);
  expect(rerunOf("npm run two", "jest", root)).toBeNull();
  expect(rerunOf("jest --collectCoverage", "jest", root)).toBeNull();
  expect(rerunOf("pytest --junitxml=out.xml", "pytest", root)).toBeNull();
  expect(rerunOf("make test", "bun", root)).toBeNull();
  writeFileSync(path.join(root, "bunfig.toml"), "[test]\ncoverage = true\n");
  expect(rerunOf("bun test", "bun", root)).toBeNull();
});

test("Given pytest with --cov in addopts (pyproject.toml, pytest.ini, setup.cfg or tox.ini), When rerunCommand runs, Then there is no rerun unless --no-cov overrides it", () => {
  const configs: Array<[string, string]> = [
    ["pyproject.toml", '[tool.pytest.ini_options]\naddopts = "--cov=pkg -q"\n'],
    ["pyproject.toml", '[tool.pytest.ini_options]\naddopts = [\n  "--cov=pkg",\n  "-q",\n]\n'],
    ["pytest.ini", "[pytest]\naddopts = -q --cov=pkg\n"],
    ["setup.cfg", "[tool:pytest]\naddopts =\n  -q\n  --cov=pkg\n"],
    ["tox.ini", "[pytest]\naddopts = --cov\n"],
  ];
  for (const [file, content] of configs) {
    const root = repo(["t/test_a.py"]);
    writeFileSync(path.join(root, file), content);
    expect(rerunOf("pytest tests", "pytest", root), `${file}: ${content}`).toBeNull();
    expect(rerunOf("pytest --no-cov tests", "pytest", root), `${file} --no-cov`).toBe(
      "pytest --no-cov ./t/a.x",
    );
  }
  const safe = repo(["t/test_a.py"]);
  writeFileSync(path.join(safe, "pyproject.toml"), '[tool.pytest.ini_options]\naddopts = "-q"\n');
  expect(rerunOf("pytest tests", "pytest", safe)).toBe("pytest ./t/a.x");
});

const ended = (log: string, fields: Partial<CheckRun> = {}): CheckRun => ({
  exitCode: 1,
  signal: null,
  timedOut: false,
  durationMs: 100,
  log,
  outputBytes: log.length,
  truncated: false,
  spawnError: null,
  cpuMs: null,
  maxRssKb: null,
  ...fields,
});

/** `rerunFailures` for `bun test`, its rerun answered with `answer`. */
const rerun = async (first: CheckRun, answer: CheckRun, platform: NodeJS.Platform = "linux") => {
  let limit = 0;
  const outcome = await rerunFailures(first, {
    argv: ["bun", "test"],
    cwd: repo([...FILES, ...MANY]),
    platform,
    run: async (_command, _files, limitMs) => {
      limit = limitMs;
      return answer;
    },
  });
  return { outcome, limit };
};
const MANY = Array.from({ length: 11 }, (_, index) => `m/${index}.test.ts`);
const GREEN = ended("", { exitCode: 0 });

test("Given a timeout, a kill, more than 10 files, written coverage or Windows, When a check fails, Then nothing is rerun", async () => {
  const many = MANY.map((file) => `${file}:\n(fail) x\n`).join("");
  const cases: Array<[CheckRun, NodeJS.Platform?]> = [
    [ended(BUN_CRASH, { timedOut: true })],
    [ended(BUN_CRASH, { signal: "SIGKILL", exitCode: 137 })],
    [ended(`${many}Ran 11 tests across 11 files. [1ms]\n`)],
    [ended(`${BUN_CRASH}File      | % Funcs | % Lines | Uncovered Line #s\n`)],
    [ended(BUN_CRASH), "win32"],
  ];
  for (const [first, platform] of cases)
    expect((await rerun(first, GREEN, platform)).outcome).toBeNull();
});

test("Given the rerun's ending, Then each file is flaky, failing alone or unknown, and the rerun always has a time limit", async () => {
  const lists = async (answer: CheckRun) => {
    const { outcome } = await rerun(ended(BUN_CRASH), answer);
    return { flaky: outcome?.flaky, failed: outcome?.failed };
  };
  expect(await lists(GREEN)).toEqual({ flaky: JS, failed: [] });
  const onlyC = "t/c.test.ts:\n(fail) x\nRan 2 tests across 2 files. [1ms]\n";
  expect(await lists(ended(onlyC))).toEqual({ flaky: ["t/a.test.ts"], failed: ["t/c.test.ts"] });
  expect(await lists(ended("cannot load config\n"))).toEqual({ flaky: [], failed: JS });
  expect(await lists(ended("", { timedOut: true }))).toEqual({ flaky: [], failed: [] });
  expect((await rerun(ended(BUN_CRASH), GREEN)).limit).toBe(60_000);
  expect((await rerun(ended(BUN_CRASH, { durationMs: 90_000 }), GREEN)).limit).toBe(90_000);
});
