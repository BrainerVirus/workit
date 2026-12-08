// The test-affected selection (scripts/test-affected.ts): which unit-tier test
// files a diff runs, when it falls back to the full tier, and when it runs none.
import { describe, expect, test } from "bun:test";
import {
  importSpecifiers,
  listTests,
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
  { file: "test/workit-pi/unrelated.test.ts", specifiers: [] },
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
    expect(selectTests(["packages/workit-pi/src/orphan.ts"], TESTS, PACKAGES)).toEqual({
      kind: "full",
      reason: "no test file mirrors or imports packages/workit-pi/src/orphan.ts",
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
    const changed = ["test/workit-pi/unrelated.test.ts", "test/workit-pi/gone.test.ts"];
    expect(selectTests(changed, TESTS, PACKAGES)).toEqual({
      kind: "some",
      files: ["test/workit-pi/unrelated.test.ts"],
    });
  });

  test("When there is no diff, Then nothing runs and the note says why", () => {
    expect(selectTests([], TESTS, PACKAGES)).toEqual({
      kind: "none",
      note: "no change against origin/main",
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
