// The failing test files a runner's output names: Bun, Vitest, Jest,
// `node --test` (spec and TAP) and pytest. check-rerun.ts reruns them for
// advice only, so a failure that cannot be named is left out, not an error.
import fs from "node:fs";
import path from "node:path";

export type TestRunner = "bun" | "vitest" | "jest" | "node" | "pytest";

const ESCAPES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;:]*[A-Za-z]`, "gu");
const JS = String.raw`\.[cm]?[jt]sx?`;

/** The line each runner ends a run with. */
const SUMMARY: Record<TestRunner, RegExp> = {
  bun: /^Ran \d+ tests? across \d+ files?\./u,
  vitest: /^\s*Test Files\s+\d+ /u,
  jest: /^Test Suites: \d+ /u,
  node: /^(?:#|ℹ) fail \d+$/u,
  pytest: /^(?:=+ )?(?:\d+ [a-z]+(?:, )?)+ in [\d.]+s/u,
};
/** Bun names a file once, above its results; on GitHub Actions the header opens a group. */
const BUN_HEADER = new RegExp(String.raw`^(?:::group::)?(\S.*[._](?:test|spec)${JS}):$`, "u");
const BUN_FAILURE = /^(?:\(fail\)|✗|# Unhandled error between tests)/u;
/** `FAIL  |project| a.test.ts > name` (Vitest), `FAIL project a.test.js (5.2 s)` (Jest). */
const FAIL_LINE = new RegExp(String.raw`^\s*FAIL\s+(?:.*?\s)??(\S+${JS})(?: \[| >| \(|$)`, "u");
const FAILURE: Record<Exclude<TestRunner, "bun">, RegExp> = {
  vitest: FAIL_LINE,
  jest: FAIL_LINE,
  // Where test() was called, which can be a helper: only a test file's name counts.
  node: new RegExp(
    String.raw`^(?:test at |\s*location: ')((?:.*/)?(?:(?:[^/]*[._-])?test|test-[^/]*)${JS}):\d+:\d+'?$`,
    "u",
  ),
  pytest: /^(?:FAILED|ERROR) (.+?\.py)(?:::| - |$)/u,
};

/** `name` relative to `cwd`, posix, when it is a file inside it. */
function fileIn(cwd: string, name: string): string | null {
  try {
    const root = fs.realpathSync(cwd);
    const relative = path.relative(root, fs.realpathSync(path.resolve(root, name)));
    const inside = relative && !relative.startsWith("..") && !path.isAbsolute(relative);
    return inside ? relative.split(path.sep).join("/") : null;
  } catch {
    return null;
  }
}

/** The runner whose summary `log` holds and the failing files it names; null without exactly one runner. */
export function failingFiles(
  log: string,
  cwd: string,
): { runner: TestRunner; files: string[] } | null {
  const lines = log
    .replace(ESCAPES, "")
    .split("\n")
    .map((line) => line.trimEnd());
  const runners = (Object.keys(SUMMARY) as TestRunner[]).filter((runner) =>
    lines.some((line) => SUMMARY[runner].test(line)),
  );
  if (runners.length !== 1) return null;
  const [runner] = runners;
  const names = new Set<string>();
  let header: string | undefined;
  for (const line of lines) {
    if (runner === "bun") header = BUN_HEADER.exec(line)?.[1] ?? header;
    const name =
      runner !== "bun"
        ? FAILURE[runner].exec(line)?.[1]
        : BUN_FAILURE.test(line)
          ? header
          : undefined;
    if (name) names.add(name);
  }
  const files = new Set([...names].flatMap((name) => fileIn(cwd, name) ?? []));
  return { runner, files: [...files].toSorted() };
}
