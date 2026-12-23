// What a test runner's own output says about a run: Bun, Vitest, Jest,
// `node --test` (spec and TAP) and pytest. `workit check` reruns the failing
// files it names (check-rerun.ts), so a report counts as read only when it
// accounts for every failure: one summary, every test file run (no bail), and
// as many named failures as the summary counts. Anything else is null.
import fs from "node:fs";
import path from "node:path";

export type TestRunner = "bun" | "vitest" | "jest" | "node" | "pytest";

export type TestReport = {
  runner: TestRunner;
  /** Tests that passed and failed (a file that failed to load can count as a failure). */
  passed: number;
  failed: number;
  /** Test files that ran; null where the runner does not count them. */
  files: number | null;
  /** Each failing file, relative to the run's directory, posix. */
  failing: string[];
};

/** A runner's reading before its file names are checked on disk; null when it does not add up. */
type Reading = Omit<TestReport, "runner"> | null;

const ESCAPES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;:]*[A-Za-z]`, "gu");
const JS = String.raw`\.[cm]?[jt]sx?`;
/** A coverage threshold fails a run whatever its tests did, and a narrower run measures less. */
const COVERAGE_FAILURE =
  /coverage threshold|does not meet (?:global )?threshold|Required test coverage|\bCoverage failure\b/iu;

/** "2 failed | 1 passed" as counts by word. */
const counts = (text: string): Map<string, number> =>
  new Map([...text.matchAll(/(\d+) ([a-z]+)/gu)].map((match) => [match[2], Number(match[1])]));
const sum = (values: Iterable<number>): number =>
  [...values].reduce((total, value) => total + value, 0);

const BUN_SUMMARY = /^Ran \d+ tests? across (\d+) files?\./u;
const BUN_FILE = new RegExp(String.raw`^(\S.*[._](?:test|spec)${JS}):$`, "u");

function readBun(lines: string[], at: number): Reading {
  const files = Number(BUN_SUMMARY.exec(lines[at])?.[1]);
  const totals = counts(lines.slice(Math.max(0, at - 9), at).join("\n"));
  const failed = totals.get("fail");
  // `--bail` prints no totals. A coverage table can carry a threshold that fails silently.
  if (failed === undefined || lines.some((line) => /^File\s+\| % Funcs/u.test(line))) return null;
  const errors = totals.get("error") ?? totals.get("errors") ?? 0;
  const failing = new Set<string>();
  let file: string | null = null;
  let marked = 0;
  let unhandled = 0;
  for (const line of lines.slice(0, at)) {
    const header = BUN_FILE.exec(line);
    if (header) {
      file = header[1];
      continue;
    }
    const error = line.startsWith("# Unhandled error between tests");
    if (!error && !/^(?:\(fail\)|✗) /u.test(line)) continue;
    if (!file) return null;
    if (error) unhandled += 1;
    else marked += 1;
    failing.add(file);
  }
  if (unhandled < errors || marked < failed - errors) return null;
  return { passed: totals.get("pass") ?? 0, failed, files, failing: [...failing] };
}

const VITEST_SUMMARY = /^\s*Test Files\s+(.*) \((\d+)\)$/u;
const VITEST_FAIL = new RegExp(
  String.raw`^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S.*?${JS})(?: \[ .* \]| > .*)?$`,
  "u",
);

function readVitest(lines: string[], at: number): Reading {
  const [, text, total] = VITEST_SUMMARY.exec(lines[at])!;
  const suites = counts(text);
  // Files `--bail` never ran are missing from the parts; an unhandled error names no failing file.
  if (sum(suites.values()) !== Number(total)) return null;
  if (lines.slice(at).some((line) => /^\s*Errors\s+\d+ error/u.test(line))) return null;
  const tests = counts(lines.slice(at).find((line) => /^\s*Tests\s/u.test(line)) ?? "");
  const failing = new Set<string>();
  for (const line of lines) {
    const match = VITEST_FAIL.exec(line);
    // A coloured badge of a project loses its bars with its colours: ` FAIL   unit  a.test.ts`.
    if (match) failing.add(match[1].split(/\s{2,}/u).at(-1)!);
  }
  if (failing.size !== (suites.get("failed") ?? 0)) return null;
  return {
    passed: tests.get("passed") ?? 0,
    failed: tests.get("failed") ?? 0,
    files: Number(total),
    failing: [...failing],
  };
}

const JEST_SUMMARY = /^Test Suites: (.*)$/u;
const JEST_FAIL = new RegExp(String.raw`^\s*FAIL\s+(\S.*?${JS})(?: \([\d.]+ m?s\))?$`, "u");

function readJest(lines: string[], at: number): Reading {
  const text = JEST_SUMMARY.exec(lines[at])![1];
  // `--bail` prints "1 of 3 total".
  if (/\d+ of \d+ total/u.test(text)) return null;
  const suites = counts(text);
  const total = suites.get("total") ?? 0;
  suites.delete("total");
  if (sum(suites.values()) !== total) return null;
  const tests = counts(lines.slice(at).find((line) => line.startsWith("Tests:")) ?? "");
  const failing = new Set<string>();
  for (const line of lines) {
    const match = JEST_FAIL.exec(line);
    if (match) failing.add(match[1].split(/\s+/u).at(-1)!);
  }
  if (failing.size !== (suites.get("failed") ?? 0)) return null;
  return {
    passed: tests.get("passed") ?? 0,
    failed: tests.get("failed") ?? 0,
    files: total,
    failing: [...failing],
  };
}

const NODE_SUMMARY = /^(?:#|ℹ) fail (\d+)$/u;
/** `test at a.test.js:3:1` (spec) or `location: '/abs/a.test.js:3:1'` (TAP). */
const NODE_LOCATION = /^(?:test at |\s*location: ')(.+):\d+:\d+'?$/u;
// The location is where test() was called: a helper that wraps it is not the file to rerun.
const NODE_TEST_FILE = new RegExp(String.raw`(?:^|[._-])test${JS}$|^test-.*${JS}$`, "u");

function readNode(lines: string[], at: number): Reading {
  const total = (word: string): number => {
    const line = lines.find((text) => new RegExp(`^(?:#|ℹ) ${word} \\d+$`, "u").test(text));
    return Number(line?.split(" ").at(-1) ?? 0);
  };
  const failed = Number(NODE_SUMMARY.exec(lines[at])![1]) + total("cancelled");
  const named = lines.flatMap((line) => NODE_LOCATION.exec(line)?.[1] ?? []);
  if (named.length < failed) return null;
  if (!named.every((file) => NODE_TEST_FILE.test(path.posix.basename(file)))) return null;
  return { passed: total("pass"), failed, files: null, failing: [...new Set(named)] };
}

const PYTEST_SUMMARY = /^(?:=+ )?((?:\d+ [a-z]+(?:, )?)+) in [\d.]+s(?: \([\d:]+\))?(?: =+)?$/u;

function readPytest(lines: string[], at: number): Reading {
  // "!!! Interrupted: 1 error during collection !!!", "!!! stopping after 1 failures !!!"
  if (lines.some((line) => /^!{3,} .* !{3,}$/u.test(line))) return null;
  const totals = counts(PYTEST_SUMMARY.exec(lines[at])![1]);
  const failed =
    (totals.get("failed") ?? 0) + (totals.get("error") ?? 0) + (totals.get("errors") ?? 0);
  const start = lines.findLastIndex((line) => /^=+ short test summary info =+$/u.test(line));
  const named = (start < 0 ? [] : lines.slice(start, at)).flatMap(
    (line) => /^(?:FAILED|ERROR) (.+?\.py)(?:::| - |$)/u.exec(line)?.[1] ?? [],
  );
  if (named.length !== failed) return null;
  return {
    passed: totals.get("passed") ?? 0,
    failed,
    files: null,
    failing: [...new Set(named)],
  };
}

const RUNNERS: Array<{
  runner: TestRunner;
  summary: RegExp;
  read: (lines: string[], at: number) => Reading;
}> = [
  { runner: "bun", summary: BUN_SUMMARY, read: readBun },
  { runner: "vitest", summary: VITEST_SUMMARY, read: readVitest },
  { runner: "jest", summary: JEST_SUMMARY, read: readJest },
  { runner: "node", summary: NODE_SUMMARY, read: readNode },
  { runner: "pytest", summary: PYTEST_SUMMARY, read: readPytest },
];

const real = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

/** `name` relative to `cwd`, posix, when it is a file inside it; a Windows path is not read. */
function fileIn(cwd: string, name: string): string | null {
  if (name.includes("\\")) return null;
  const root = real(cwd);
  const file = real(path.resolve(root, name));
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return fs.existsSync(file) ? relative : null;
}

/** The one test run `log` reports, or null when it does not name every failure. */
export function readTestReport(log: string, cwd: string): TestReport | null {
  const text = log.replace(ESCAPES, "").replace(/\r\n?/gu, "\n");
  if (COVERAGE_FAILURE.test(text)) return null;
  const lines = text.split("\n").map((line) => line.trimEnd());
  const found = lines.flatMap((line, at) =>
    RUNNERS.filter(({ summary }) => summary.test(line)).map((entry) => ({ ...entry, at })),
  );
  if (found.length !== 1) return null;
  const [{ runner, read, at }] = found;
  const reading = read(lines, at);
  if (!reading) return null;
  const failing = new Set<string>();
  for (const name of reading.failing) {
    const file = fileIn(cwd, name);
    if (!file) return null;
    failing.add(file);
  }
  return { runner, ...reading, failing: [...failing].toSorted() };
}
