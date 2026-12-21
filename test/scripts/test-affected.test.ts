// The test-affected selection (scripts/test-affected.ts): which unit-tier test
// files a diff runs, when it falls back to the full tier, and when it runs none.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { localWorkers, runArgs } from "@/scripts/test";
import {
  DOCS_TESTS,
  importSpecifiers,
  listTests,
  namedDocs,
  selectTests,
  workspacePackages,
} from "@/scripts/test-affected";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

const PACKAGES = new Map([["@workit-dev/core", "packages/workit-core"]]);

const TESTS = [
  { file: "test/workit-core/stats/stats.test.ts", specifiers: ["bun:test"] },
  { file: "test/workit-core/stats/audit.test.ts", specifiers: [] },
  {
    file: "test/workit-cli/verbs.test.ts",
    specifiers: ["@/packages/workit-core/src/stats/stats"],
  },
  {
    file: "test/workit-cli/by-package.test.ts",
    specifiers: ["@workit-dev/core/src/ledger/store.ts"],
  },
  {
    file: "test/workit-core/ledger-store-extra.test.ts",
    specifiers: ["./helpers/store-fixture"],
  },
  { file: "test/workit-core/ledger.test.ts", specifiers: ["@/packages/workit-core/src/ledger"] },
  { file: "test/workit-core/doctor.test.ts", specifiers: ["@/packages/workit-core/src/doctor"] },
  { file: "test/workit-mcp/unrelated.test.ts", specifiers: [] },
];

describe("Given a diff touching only one source module", () => {
  test("When it is a core module in a subdirectory, Then its mirrored directory and its importers run", () => {
    expect(selectTests(["packages/workit-core/src/stats/stats.ts"], TESTS, PACKAGES)).toEqual({
      kind: "some",
      files: [
        "test/workit-cli/verbs.test.ts",
        "test/workit-core/stats/audit.test.ts",
        "test/workit-core/stats/stats.test.ts",
      ],
    });
  });

  test("When a test imports it by package name, Then that test runs", () => {
    expect(selectTests(["packages/workit-core/src/ledger/store.ts"], TESTS, PACKAGES)).toEqual({
      kind: "some",
      files: ["test/workit-cli/by-package.test.ts"],
    });
  });

  test("When a test helper changes, Then the tests importing it by relative path run", () => {
    expect(selectTests(["test/workit-core/helpers/store-fixture.ts"], TESTS, PACKAGES)).toEqual({
      kind: "some",
      files: ["test/workit-core/ledger-store-extra.test.ts"],
    });
  });

  test("When a root module's only tests are packaging tests, Then nothing runs and the note names the packaging check", () => {
    const selection = selectTests(["packages/workit-core/src/doctor.ts"], TESTS, PACKAGES);
    expect(selection.kind).toBe("none");
    expect(selection).toHaveProperty("note", expect.stringContaining("workit check packaging"));
  });

  test("When no test mirrors or imports it, Then the full tier runs and names the file", () => {
    expect(selectTests(["packages/workit-mcp/src/orphan.ts"], TESTS, PACKAGES)).toEqual({
      kind: "full",
      reason: "no test file mirrors or imports packages/workit-mcp/src/orphan.ts",
    });
  });
});

describe("Given a diff the selection cannot map", () => {
  for (const [file, reason] of [
    ["bun.lock", "bun.lock is outside packages/*/src and test/"],
    ["tsconfig.json", "tsconfig.json is outside packages/*/src and test/"],
    ["scripts/test.ts", "scripts/test.ts is outside packages/*/src and test/"],
    [
      "packages/workit-core/src/hooks/index.ts",
      "packages/workit-core/src/hooks/index.ts is a package entry",
    ],
    ["packages/workit-core/src/core.ts", "packages/workit-core/src/core.ts is a package entry"],
    ["test/fixtures/sample.json", "test/fixtures/sample.json is outside packages/*/src and test/"],
  ] as const) {
    test(`When it touches ${file}, Then the full tier runs and names the reason`, () => {
      const changed = ["packages/workit-core/src/stats/stats.ts", file];
      expect(selectTests(changed, TESTS, PACKAGES)).toEqual({ kind: "full", reason });
    });
  }
});

describe("Given changed test files", () => {
  test("When a test file changes, Then it runs itself; a deleted one is dropped", () => {
    const changed = ["test/workit-mcp/unrelated.test.ts", "test/workit-mcp/gone.test.ts"];
    expect(selectTests(changed, TESTS, PACKAGES)).toEqual({
      kind: "some",
      files: ["test/workit-mcp/unrelated.test.ts"],
    });
  });

  test("When there is no diff, Then nothing runs and the note says why", () => {
    expect(selectTests([], TESTS, PACKAGES)).toEqual({
      kind: "none",
      note: "no changed file",
    });
  });
});

test("importSpecifiers reads static, side-effect, dynamic and require imports", () => {
  const source = [
    'import { a } from "@/x/a";',
    'import "./side";',
    'export * from "../re";',
    'const b = await import("@/x/b");',
    'const c = require("pkg/c");',
  ].join("\n");
  expect(importSpecifiers(source)).toEqual(["@/x/a", "./side", "../re", "@/x/b", "pkg/c"]);
});

test("Given this repo, When stats.ts changes, Then its own tests run and not the whole suite", () => {
  const tests = listTests(REPO_ROOT, "test");
  const selection = selectTests(
    ["packages/workit-core/src/stats/stats.ts"],
    tests,
    workspacePackages(REPO_ROOT),
  );
  expect(selection.kind).toBe("some");
  const files = selection.kind === "some" ? selection.files : [];
  expect(files).toContain("test/workit-core/stats/stats.test.ts");
  expect(files.length).toBeLessThan(tests.length / 10);
});

describe("Given this repo and a docs change", () => {
  const tests = listTests(REPO_ROOT, "test");
  const packages = workspacePackages(REPO_ROOT);
  const select = (...changed: string[]) => selectTests(changed, tests, packages);
  const docsTests = DOCS_TESTS.toSorted();

  test("When CHANGELOG.md changes next to a source file, Then the selection is the same as without it", () => {
    const source = "packages/workit-core/src/stats/stats.ts";
    expect(select(source).kind).toBe("some");
    expect(select("CHANGELOG.md", source)).toEqual(select(source));
  });

  test("When only CHANGELOG.md changes, Then the docs tests and the test that reads the real file run", () => {
    expect(select("CHANGELOG.md")).toEqual({
      kind: "some",
      files: [...docsTests, "test/scripts/roll-changelog-real.test.ts"].toSorted(),
    });
  });

  test("When only a guide no test names changes, Then only the docs tests run", () => {
    // Joined so this file does not itself name the guide.
    const guide = ["docs", "guides", "x.md"].join("/");
    expect(select(guide)).toEqual({ kind: "some", files: docsTests });
    expect(select("README.md")).toEqual({ kind: "some", files: docsTests });
  });

  test("When a file that a test or its helper names changes, Then that test runs too", () => {
    const filesOf = (file: string) => {
      const selection = select(file);
      return selection.kind === "some" ? selection.files : [];
    };
    expect(filesOf(".gitattributes")).toContain("test/workit-core/gitattributes.test.ts");
    expect(filesOf("docs/qualification/context-budget.json")).toContain(
      "test/behavior/context-budget.test.ts",
    );
  });

  test("When a doc changes next to an unmapped file or a skill, Then the full tier still runs", () => {
    expect(select("README.md", "bun.lock").kind).toBe("full");
    expect(select("CHANGELOG.md", "tsconfig.json").kind).toBe("full");
    expect(select("packages/workit-core/skills/workit-ship/SKILL.md").kind).toBe("full");
  });

  test("Then the docs tests are the ones CI's fast checks run", () => {
    const ci = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    const command = /"bun test (test\/artifacts\/docs-commands[^"]*)"/.exec(ci)?.[1] ?? "";
    expect(command.split(" ").toSorted()).toEqual(docsTests);
  });
});

test("namedDocs ignores a root Markdown name that belongs to a fixture repo", () => {
  expect(
    namedDocs('path.join(REPO_ROOT, "SECURITY.md"); repo.write("CHANGELOG.md", "x");'),
  ).toEqual(["SECURITY.md"]);
});

describe("Given a local run", () => {
  const machine = { cpus: 14, availableMb: 16_000, env: {} };

  test("When memory and cores are plentiful, Then it uses four workers", () => {
    expect(localWorkers(machine).workers).toBe(4);
    expect(runArgs(["./a.test.ts"], [], 4)).toContain("--parallel=4");
  });

  test("When little memory is available, Then it uses fewer workers and says how many", () => {
    const low = localWorkers({ ...machine, availableMb: 500 });
    expect(low.workers).toBe(2);
    expect(low.note).toContain("test workers: 2 ");
    expect(low.note).toContain("500 MB available");
    expect(localWorkers({ ...machine, availableMb: 50 }).workers).toBe(1);
  });

  test("When there are few cores, Then it uses one worker per core", () => {
    expect(localWorkers({ ...machine, cpus: 2 }).workers).toBe(2);
  });

  test("When fewer files than workers are selected, Then it uses one worker per file", () => {
    expect(localWorkers(machine, 2).workers).toBe(2);
  });

  test("When WORKIT_TEST_WORKERS is set, Then it wins, and a bad value is refused", () => {
    const withEnv = (value: string) =>
      localWorkers({ ...machine, availableMb: 50, env: { WORKIT_TEST_WORKERS: value } });
    expect(withEnv("6").workers).toBe(6);
    expect(() => withEnv("many")).toThrow("WORKIT_TEST_WORKERS");
  });

  test("When it runs in CI, Then the tier stays serial and isolated", () => {
    expect(localWorkers({ ...machine, env: { CI: "true" } }).workers).toBe(1);
    expect(runArgs(["./a.test.ts"], [], 1)).toContain("--isolate");
  });
});
