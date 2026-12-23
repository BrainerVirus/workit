import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTestReport } from "@/packages/workit-core/src/check-report";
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
const BUN_BAIL = `bun test v1.4.5 (a7733435c)

t/a.test.ts:
(fail) adds [0.15ms]
Ran 1 test across 1 file. [3.00ms]
Bailed out after 1 failure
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

test("Given real reporter output with colours, When it is read, Then each runner's failing files and counts are named", () => {
  const root = repo(FILES);
  const read = (log: string) => readTestReport(log, root);
  expect(read(BUN_COLOR)).toEqual({ runner: "bun", passed: 2, failed: 2, files: 3, failing: JS });
  expect(read(BUN_CRASH)).toEqual({ runner: "bun", passed: 1, failed: 2, files: 3, failing: JS });
  const suites = { passed: 1, failed: 1, files: 3, failing: JS };
  expect(read(VITEST_COLOR)).toEqual({ runner: "vitest", ...suites });
  expect(read(VITEST_PROJECT)).toEqual({ runner: "vitest", ...suites });
  expect(read(VITEST_PROJECT.replaceAll(BADGE, "|unit| "))).toEqual({
    runner: "vitest",
    ...suites,
  });
  expect(read(JEST_COLOR)).toEqual({ runner: "jest", ...suites });
  const node = { runner: "node", passed: 1, failed: 2, files: null, failing: JS } as const;
  expect(read(NODE_SPEC)).toEqual(node);
  expect(read(nodeTap(root))).toEqual(node);
  expect(read(PYTEST_COLOR)).toEqual({
    runner: "pytest",
    passed: 2,
    failed: 2,
    files: null,
    failing: ["t/test_a.py", "t/test_c.py"],
  });
  expect(read("F.  [100%]\n1 failed, 1 passed in 0.03s\n")).toBeNull();
});

test("Given a report that may leave a failure out, When it is read, Then it names nothing", () => {
  const root = repo([...FILES, "t/helper.js"]);
  const unread: Record<string, string> = {
    "bun --bail": BUN_BAIL,
    "vitest --bail": VITEST_COLOR.replace("(3)", "(4)"),
    "vitest unhandled error": `${VITEST_COLOR}     Errors  1 error\n`,
    "jest --bail": JEST_COLOR.replace("3 total", "3 of 5 total"),
    "jest coverage threshold": `${JEST_COLOR}Jest: "global" coverage threshold for lines (100%) not met: 0%\n`,
    "pytest interrupted": `${PYTEST_COLOR}!!!!!!!!!! stopping after 2 failures !!!!!!!!!!\n`,
    "a count above the named failures": BUN_CRASH.replace("2 fail", "3 fail"),
    "two runs in one log": BUN_CRASH + BUN_CRASH,
    "a file that is not here": BUN_CRASH.replaceAll("t/c.test.ts", "t/gone.test.ts"),
    "Windows paths": BUN_CRASH.replaceAll("t/", "t\\"),
    "node failures located in a helper": NODE_SPEC.replace("at t/a.test.ts", "at t/helper.js"),
    "a node failure without a location": NODE_SPEC.replace("fail 2", "fail 3"),
    "a linter": "a.ts:1:7: error no-unused-vars\nFound 1 error.\n",
  };
  const read = Object.entries(unread).filter(([, log]) => readTestReport(log, root) !== null);
  expect(read.map(([name]) => name)).toEqual([]);
});

test("Given how repositories start their tests, When the failing file is rerun, Then its targets are replaced and its flags kept", () => {
  const scripts = {
    test: "NODE_ENV=test jest --config j.json src",
    unit: "tsc --noEmit && vitest run --dir t",
    node: "node --test t/*.test.js",
    wrapped: "bun scripts/test.ts unit",
    chained: "jest -c a.json && jest -c b.json",
    later: "vitest run && node lint.js",
    masked: "jest || true",
    posted: "jest",
    postposted: "node report.js",
  };
  const root = repo([], { scripts });
  const argv = (command: string, runner: Parameters<typeof rerunCommand>[2]) =>
    rerunCommand(command.split(" "), root, runner, ["t/a.x"])?.argv.join(" ") ?? null;
  expect(argv("bun test --timeout 900 t/a.x t/b.x", "bun")).toBe("bun test --timeout 900 ./t/a.x");
  expect(argv("bun run wrapped", "bun")).toBe("bun scripts/test.ts unit ./t/a.x");
  expect(rerunCommand(["npm", "test"], root, "jest", ["t/a.x"])).toMatchObject({
    argv: ["jest", "--config", "j.json", "--runTestsByPath", "./t/a.x"],
    env: { NODE_ENV: "test" },
  });
  expect(argv("pnpm run unit", "vitest")).toBe("vitest run --dir t t/a.x");
  expect(argv("npx vitest run --shard=1/3 t", "vitest")).toBe("npx vitest run t/a.x");
  expect(argv("npm run node", "node")).toBe("node --test ./t/a.x");
  expect(argv("uv run python -m pytest -k fast tests", "pytest")).toBe(
    "uv run python -m pytest -k fast ./t/a.x",
  );
  // The failing step may not be the one that would be rerun, or a later one would be skipped.
  for (const name of ["chained", "later", "masked", "posted"])
    expect(argv(`npm run ${name}`, "jest")).toBeNull();
  // The output is another runner's than the command's; make takes targets, not files.
  expect(argv("bun test", "jest")).toBeNull();
  expect(argv("make test", "bun")).toBeNull();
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
const passing = (tests: number, files: number) =>
  ended(` ${tests} pass\n 0 fail\nRan ${tests} tests across ${files} files. [1ms]\n`, {
    exitCode: 0,
  });

/** `rerunFailures` for `bun test`, answering each rerun with the next of `answers`. */
const rerun = async (first: CheckRun, answers: CheckRun[], platform: NodeJS.Platform = "linux") => {
  const batches: string[][] = [];
  const outcome = await rerunFailures(first, {
    argv: ["bun", "test"],
    cwd: repo(FILES),
    base: null,
    platform,
    run: async (_command, files) => {
      batches.push(files);
      return answers[batches.length - 1] ?? null;
    },
  });
  return { ...outcome, batches };
};

test("Given a timeout, a kill, a cut log, an unreadable report or Windows, When a check fails, Then nothing is rerun", async () => {
  const cases: Array<[CheckRun, NodeJS.Platform?]> = [
    [ended(BUN_CRASH, { timedOut: true })],
    [ended(BUN_CRASH, { signal: "SIGKILL", exitCode: 137 })],
    [ended(BUN_CRASH, { truncated: true })],
    [ended("src/a.ts:1:1: error\n")],
    [ended(BUN_CRASH), "win32"],
  ];
  for (const [first, platform] of cases) {
    const outcome = await rerun(first, [passing(9, 9)], platform);
    expect(outcome.batches).toEqual([]);
    expect(outcome.result).toBe(first);
  }
});

test("Given no known base, When the files pass alone, Then they must pass twice, and the times add up", async () => {
  const twice = await rerun(ended(BUN_CRASH), [passing(2, 2), passing(2, 2)]);
  expect(twice.batches).toEqual([JS, JS]);
  expect(twice.result).toMatchObject({ exitCode: 0, durationMs: 300 });
  expect(twice.rerun).toMatchObject({ result: "passed", files: JS });
  const second = ended("(fail) again\n");
  const lucky = await rerun(ended(BUN_CRASH), [passing(2, 2), second]);
  expect(lucky.result.exitCode).toBe(1);
  expect(lucky.shown).toBe(second);
});

test("Given a rerun that exits 0 without showing the tests pass, or times out, Then the first failure stands", async () => {
  const unproven = [
    ended("nothing ran\n", { exitCode: 0 }),
    passing(1, 1),
    passing(2, 1),
    ended("", { timedOut: true, exitCode: 137 }),
  ];
  for (const answer of unproven) {
    const first = ended(BUN_CRASH, { exitCode: 3 });
    const outcome = await rerun(first, [answer, passing(2, 2)]);
    expect(outcome.rerun?.result).toBe("unproven");
    expect(outcome.result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(outcome.shown).toBe(first);
  }
});
