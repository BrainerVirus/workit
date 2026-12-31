// The repo rule `test-on-its-system` (#1555): what it reads as a test for Windows or
// macOS only, and that it knows what the jobs of those systems run.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/scripts/repo-rules/check.mts";
import { ciShardArgs } from "@/scripts/test";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

let root = "";
beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "wk-its-system-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The lines the rule reports, as `<file>:<line>` and the systems it names. */
const hits = (files: Record<string, string>): string[] => {
  rmSync(path.join(root, "test"), { recursive: true, force: true });
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), source);
  }
  const err: string[] = [];
  main(["--root", root], { out: () => {}, err: (line) => err.push(line) });
  return err.flatMap((line) => {
    const hit = /^(\S+:\d+):\d+ workit\/test-on-its-system: a test only for (.+?) is in no /u.exec(
      line,
    );
    return hit ? [`${hit[1]} ${hit[2]}`] : [];
  });
};
/** What the rule says of one snippet in a folder that only Linux runs. */
const says = (source: string): string[] =>
  hits({ "test/workit-cli/a.test.ts": source }).map((hit) => hit.replace(/^\S+:/u, ""));

const WIN = 'process.platform === "win32"';
const NOT_WIN = 'process.platform !== "win32"';

test.each([
  ["if", `test.if(${WIN})("a", () => {});`, "1 windows"],
  ["runIf", `test.runIf(${WIN})("a", () => {});`, "1 windows"],
  ["skipIf", `test.skipIf(${NOT_WIN})("a", () => {});`, "1 windows"],
  ["todoIf", `test.todoIf(${NOT_WIN})("a", () => {});`, "1 windows"],
  [
    "skipIf Linux",
    `test.skipIf(process.platform === "linux")("a", () => {});`,
    "1 windows and macos",
  ],
  [
    "a negated condition",
    `test.skipIf(!("darwin" === process.platform))("a", () => {});`,
    "1 macos",
  ],
  [
    "one side of &&",
    `declare const x: boolean;\ntest.if(x && ${WIN})("a", () => {});`,
    "2 windows",
  ],
  [
    "both sides of ||",
    `test.if(${WIN} || process.platform === "darwin")("a", () => {});`,
    "1 windows and macos",
  ],
  ["a table", `test.if(${WIN}).each([1])("a %d", () => {});`, "1 windows"],
  ["e ? test : test.skip", `(${WIN} ? test : test.skip)("a", () => {});`, "1 windows"],
  [
    "e ? test.skip : test",
    `const it = ${NOT_WIN} ? test.skip : test;\nit("a", () => {});`,
    "2 windows",
  ],
  [
    "a constant list",
    `const STEADY = ["win32", "darwin"].includes(process.platform);\ntest.if(STEADY)("a", () => {});`,
    "2 windows and macos",
  ],
  [
    "a constant of a constant",
    `const here = process.platform;\nconst win = here === "win32";\ntest.if(win)("a", () => {});`,
    "3 windows",
  ],
  [
    "an early return",
    `test("a", () => {\n  const x = 1;\n  if (${NOT_WIN}) return;\n  x;\n});`,
    "1 windows",
  ],
  [
    "an early return in a block",
    `test("a", () => {\n  if (${NOT_WIN}) {\n    return;\n  }\n});`,
    "1 windows",
  ],
  ["an if around it", `if (${WIN}) {\n  test("a", () => {});\n}`, "2 windows"],
  [
    "a describe, said once",
    `describe.if(${WIN})("d", () => {\n  test("a", () => {});\n  describe("e", () => {\n    test("b", () => {});\n  });\n});`,
    "1 windows",
  ],
  [
    "what a describe leaves",
    `describe.skipIf(${WIN})("d", () => {\n  test("a", () => {});\n  test.skipIf(process.platform === "linux")("b", () => {});\n});`,
    "3 macos",
  ],
])("A gate that leaves a test to Windows or macOS is reported: %s", (_name, source, hit) => {
  expect(says(source)).toEqual([hit]);
});

test.each([
  ["skipIf Windows", `test.skipIf(${WIN})("a", () => {});`],
  ["skipIf Windows or root", `test.skipIf(${WIN} || process.getuid?.() === 0)("a", () => {});`],
  ["Windows or anything", `declare const x: boolean;\ntest.if(${WIN} || x)("a", () => {});`],
  ["a list with Linux", `test.if(["win32", "linux"].includes(process.platform))("a", () => {});`],
  ["not Windows, by a constant", `const posix = ${NOT_WIN};\ntest.if(posix)("a", () => {});`],
  ["Windows ? test.skip : test", `(${WIN} ? test.skip : test)("a", () => {});`],
  ["a return on Windows", `test("a", () => {\n  if (${WIN}) return;\n});`],
  [
    "a return after a check for all",
    `test("a", () => {\n  expect(1).toBe(1);\n  if (${NOT_WIN}) return;\n});`,
  ],
  [
    "a check, then a return",
    `test("a", () => {\n  if (${NOT_WIN}) {\n    expect(1).toBe(1);\n    return;\n  }\n  expect(2).toBe(2);\n});`,
  ],
  ["a return of a check", `test("a", () => {\n  if (${NOT_WIN}) return expect(1).toBe(1);\n});`],
  [
    "a parameter with a constant's name",
    `const windows = ${WIN};\ntest.each([true, false])("a %p", (windows) => {\n  if (!windows) return;\n});`,
  ],
  [
    "a parameter taken apart",
    `const windows = ${WIN};\ntest.each([{ windows: true }])("a", ({ windows = false }) => {\n  if (!windows) return;\n});`,
  ],
  [
    "the platform of something else",
    `declare const fake: { platform(): string };\ntest.if(fake.platform() === "win32")("a", () => {});`,
  ],
  ["a value by system", `test("a", () => {}, ${WIN} ? 60_000 : 20_000);`],
  ["a test of no system", `test.skip("a", () => {});`],
])("A test that Linux runs too, or none, is left alone: %s", (_name, source) => {
  expect(says(source)).toEqual([]);
});

/** The test files of `files` that `bun test` runs for a leg, by the arguments of its shards. */
const selected = (leg: "macos" | "windows", files: readonly string[]): string[] => {
  const chosen = (ciShardArgs(leg, "1/1", undefined, root) ?? [])
    .filter((arg) => arg.startsWith("./"))
    .map((arg) => arg.slice(2));
  return files.filter((file) =>
    chosen.some((one) => file === one || file.startsWith(`${one.replace(/\/$/u, "")}/`)),
  );
};

test("The rule stays quiet in exactly the files that the jobs of each system run", () => {
  const workflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  for (const [leg, platform] of [
    ["macos", "darwin"],
    ["windows", "win32"],
  ] as const) {
    expect(workflow).toContain(`run: bun scripts/test.ts ci ${leg} "$`);
    // Every test file of the repo, as a test for this system alone.
    const files = [...new Bun.Glob("test/**/*.test.{ts,tsx}").scanSync(REPO_ROOT)]
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => !file.startsWith("test/fixtures/"))
      .toSorted();
    const gate = `test.if(process.platform === "${platform}")("a", () => {});\n`;
    const found = hits(Object.fromEntries(files.map((file) => [file, gate])));
    const reported = new Set(found.map((hit) => hit.replace(/:\d+ .*$/u, "")));
    const run = selected(leg, files);
    expect(run.length).toBeGreaterThan(100);
    expect(files.filter((file) => !reported.has(file))).toEqual(run);
  }
});
