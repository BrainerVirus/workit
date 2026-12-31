// The test-affected selection (scripts/test-affected.ts): which unit-tier test
// files a diff runs, when it falls back to the full tier, and when it runs none.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DOCS_TESTS, affectedOn, ciAffectedArgs, localWorkers, runArgs } from "@/scripts/test";
import {
  buildGraphFromModules,
  buildImportGraph,
  hasDynamicImport,
  importSpecifiers,
  listTests,
  namedDocs,
  namedFixtures,
  planCiTests,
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

  test("When only a guide, root README, or package README changes, Then only the docs tests run", () => {
    // Joined so this file does not itself name the guide.
    const guide = ["docs", "guides", "x.md"].join("/");
    expect(select(guide)).toEqual({ kind: "some", files: docsTests });
    expect(select("README.md")).toEqual({ kind: "some", files: docsTests });
    expect(select("packages/workit-antigravity/README.md")).toEqual({
      kind: "some",
      files: docsTests,
    });
  });

  test("Then workit-paths.test.ts is included in DOCS_TESTS", () => {
    expect(DOCS_TESTS).toContain("test/workit-core/workit-paths.test.ts");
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
    expect(ci).toContain('"bun scripts/test.ts docs"');
  });
});

test("namedDocs ignores a root Markdown name that belongs to a fixture repo", () => {
  expect(
    namedDocs('path.join(REPO_ROOT, "SECURITY.md"); repo.write("CHANGELOG.md", "x");'),
  ).toEqual(["SECURITY.md"]);
});

test("namedFixtures reads direct, relative, path.join, and template-literal fixture references without trailing slashes", () => {
  const source = [
    'const a = path.join(REPO_ROOT, "test/fixtures/hook-prefilter.json");',
    'const b = path.resolve(import.meta.dir, "../../fixtures/hooks/claude-code");',
    'const c = path.join(REPO_ROOT, "test", "fixtures", "store-dir.json");',
    "const d = path.join(import.meta.dir, `../fixtures/changelog-roll-race/${name}.md`);",
  ].join("\n");
  expect(namedFixtures(source)).toEqual([
    "test/fixtures/hook-prefilter.json",
    "test/fixtures/hooks/claude-code",
    "test/fixtures/changelog-roll-race",
    "test/fixtures/store-dir.json",
  ]);
});

test("Given a template-literal fixture directory reference, When a file under it changes, Then the test matches", () => {
  const tests = [
    ...TESTS,
    {
      file: "test/workit-cli/git-rebase-changelog.test.ts",
      specifiers: [],
      fixtures: namedFixtures(
        "path.join(import.meta.dir, `../fixtures/changelog-roll-race/${name}.md`)",
      ),
    },
    { file: "test/workit-core/gitattributes.test.ts", specifiers: [] },
  ];
  expect(selectTests(["test/fixtures/changelog-roll-race/base.md"], tests, PACKAGES)).toEqual({
    kind: "some",
    files: [
      "test/workit-cli/git-rebase-changelog.test.ts",
      "test/workit-core/gitattributes.test.ts",
    ],
  });
});

describe("Given Rust-only and fixture-backed changes", () => {
  const withFixture = [
    ...TESTS,
    {
      file: "test/workit-core/hooks/hook-prefilter-fixture.test.ts",
      specifiers: [],
      fixtures: ["test/fixtures/hook-prefilter.json"],
    },
    {
      file: "test/workit-core/gitattributes.test.ts",
      specifiers: [],
    },
  ];

  test("When only Rust files change, Then no TS unit test runs and it does not fall back to full", () => {
    const selection = selectTests(
      [
        "crates/wk-core/src/lib.rs",
        "crates/workit-native/src/main.rs",
        "Cargo.toml",
        "Cargo.lock",
        "rust-toolchain.toml",
        ".github/workflows/rust.yml",
      ],
      withFixture,
      PACKAGES,
    );
    expect(selection).toEqual({
      kind: "none",
      note: "only Rust files changed (tested by cargo test / rust.yml)",
    });
  });

  test("When a Rust-only fixture or golden file changes, Then gitattributes.test.ts runs", () => {
    expect(
      selectTests(
        ["crates/workit-native/tests/fixtures/hook-prefilter.mjs"],
        withFixture,
        PACKAGES,
      ),
    ).toEqual({
      kind: "some",
      files: ["test/workit-core/gitattributes.test.ts"],
    });
  });

  test("When Rust files change beside a named fixture and its TS test, Then only that test and gitattributes run", () => {
    const selection = selectTests(
      [
        ".github/workflows/rust.yml",
        "crates/wk-core/src/hook/prefilter.rs",
        "test/fixtures/hook-prefilter.json",
        "test/workit-core/hooks/hook-prefilter-fixture.test.ts",
      ],
      withFixture,
      PACKAGES,
    );
    expect(selection).toEqual({
      kind: "some",
      files: [
        "test/workit-core/gitattributes.test.ts",
        "test/workit-core/hooks/hook-prefilter-fixture.test.ts",
      ],
    });
  });
});

describe("Given a transitive reverse-import graph", () => {
  test("When a leaf module is imported via another module and a test helper, Then transitive closure finds the test", () => {
    const tests = [
      { file: "test/workit-core/leaf.test.ts", specifiers: ["./leaf-helper"] },
      { file: "test/workit-core/other.test.ts", specifiers: [] },
    ];
    const graph = buildGraphFromModules(
      [
        { file: "packages/workit-core/src/leaf.ts", specifiers: [] },
        { file: "packages/workit-core/src/mid/index.ts", specifiers: ["../leaf"] },
        { file: "test/workit-core/leaf-helper.ts", specifiers: ["@/packages/workit-core/src/mid"] },
        ...tests,
      ],
      PACKAGES,
    );
    expect(selectTests(["packages/workit-core/src/leaf.ts"], tests, PACKAGES, graph)).toEqual({
      kind: "some",
      files: ["test/workit-core/leaf.test.ts"],
    });
    const plan = planCiTests(
      ["packages/workit-core/src/leaf.ts"],
      tests,
      PACKAGES,
      { ubuntu: {}, windows: {} },
      graph,
    );
    expect(plan).toEqual({
      mode: "affected",
      ubuntuTests: ["test/workit-core/leaf.test.ts"],
      portedTests: ["test/workit-core/leaf.test.ts"],
      packaging: true, // transitive dependent touches barrel mid/index.ts
      reason: "1 ubuntu, 1 ported, packaging=true",
    });
  });

  test("When a transitively reached source module uses a dynamic import, Then CI fails open to full", () => {
    expect(hasDynamicImport("const x = await import(modPath);")).toBe(true);
    expect(hasDynamicImport('// import(foo)\nconst x = await import("./fixed");')).toBe(false);
    const tests = [{ file: "test/workit-core/dyn.test.ts", specifiers: [] }];
    const graph = buildGraphFromModules(
      [
        { file: "packages/workit-core/src/base.ts", specifiers: [] },
        {
          file: "packages/workit-core/src/loader.ts",
          specifiers: ["./base"],
          dynamicImport: true,
        },
        ...tests,
      ],
      PACKAGES,
    );
    const plan = planCiTests(
      ["packages/workit-core/src/base.ts"],
      tests,
      PACKAGES,
      { ubuntu: {}, windows: {} },
      graph,
    );
    expect(plan).toEqual({
      mode: "full",
      reason: "packages/workit-core/src/loader.ts uses a dynamic import",
    });
  });

  test("Given this repo's graph, When git/run.ts, cli/outgoing.ts, or core/methods.ts changes, Then transitive dependents are captured and CI fails open to full", () => {
    const tests = listTests(REPO_ROOT, "test");
    const packages = workspacePackages(REPO_ROOT);
    const graph = buildImportGraph(REPO_ROOT, packages);

    // core/methods.ts reaches test/behavior/context-budget.test.ts via its helper
    expect(
      graph.importers
        .get("packages/workit-core/src/core/methods")
        ?.has("test/behavior/context-budget"),
    ).toBe(true);
    expect(
      graph.importers.get("test/behavior/context-budget")?.has("test/behavior/context-budget.test"),
    ).toBe(true);

    // cli/outgoing.ts transitively reaches main.ts and >60 tests (including context-budget.test.ts)
    const outgoingSelection = selectTests(
      ["packages/workit-cli/src/outgoing.ts"],
      tests,
      packages,
      graph,
    );
    expect(outgoingSelection.kind).toBe("some");
    if (outgoingSelection.kind === "some") {
      expect(outgoingSelection.files.length).toBeGreaterThan(60);
      expect(outgoingSelection.files).toContain("test/behavior/context-budget.test.ts");
    }

    expect(
      planCiTests(["packages/workit-core/src/git/run.ts"], tests, packages, undefined, graph).mode,
    ).toBe("full");
    expect(
      planCiTests(["packages/workit-cli/src/outgoing.ts"], tests, packages, undefined, graph).mode,
    ).toBe("full");
    expect(
      planCiTests(["packages/workit-core/src/core/methods.ts"], tests, packages, undefined, graph)
        .mode,
    ).toBe("full");
  });
});

test("Given empty AFFECTED_TESTS env, When scripts/test.ts ci-affected runs, Then it fails closed", () => {
  const res = spawnSync("bun", [path.join(REPO_ROOT, "scripts/test.ts"), "ci-affected", "ubuntu"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, PATH: process.env.PATH, AFFECTED_TESTS: "" },
  });
  expect(res.status).toBe(2);
  expect(res.stderr).toContain("AFFECTED_TESTS must be a JSON array");
});

describe("Given PR CI planning (planCiTests & ciAffectedArgs)", () => {
  test("When a bounded core source module changes, Then CI plans affected mode with ubuntu and ported subsets", () => {
    const plan = planCiTests(["packages/workit-core/src/stats/stats.ts"], TESTS, PACKAGES);
    expect(plan).toEqual({
      mode: "affected",
      ubuntuTests: [
        "test/workit-cli/verbs.test.ts",
        "test/workit-core/stats/audit.test.ts",
        "test/workit-core/stats/stats.test.ts",
      ],
      portedTests: ["test/workit-core/stats/audit.test.ts", "test/workit-core/stats/stats.test.ts"],
      packaging: false,
      reason: "3 ubuntu, 2 ported, packaging=false",
    });
  });

  test("When only Rust files change, Then CI plans affected mode with empty TS test lists", () => {
    const plan = planCiTests(["crates/wk-core/src/lib.rs", "Cargo.toml"], TESTS, PACKAGES);
    expect(plan).toEqual({
      mode: "affected",
      ubuntuTests: [],
      portedTests: [],
      packaging: false,
      reason: "only Rust files changed (tested by rust.yml)",
    });
  });

  test("When a packaging-backed core module changes, Then CI enables packaging and runs ported tests", () => {
    const plan = planCiTests(["packages/workit-core/src/doctor.ts"], TESTS, PACKAGES);
    expect(plan).toEqual({
      mode: "affected",
      ubuntuTests: [],
      portedTests: ["test/workit-core/doctor.test.ts"],
      packaging: true,
      reason: "0 ubuntu, 1 ported, packaging=true",
    });
  });

  test("When multiple affected tests exceed the Windows single-runner budget, Then CI falls back to full sharded mode", () => {
    const plan = planCiTests(["packages/workit-core/src/stats/stats.ts"], TESTS, PACKAGES, {
      ubuntu: {},
      windows: {
        "test/workit-core/stats/stats.test.ts": 70_000,
        "test/workit-core/stats/audit.test.ts": 70_000,
      },
    });
    expect(plan.mode).toBe("full");
  });

  test("When a launcher test changes, Then the plan hands it to the ported legs, and only Windows runs it", () => {
    const file = "test/workit-codex/guard-launcher.test.ts";
    const plan = planCiTests([file], [...TESTS, { file, specifiers: [] }], PACKAGES);
    expect(plan).toMatchObject({ mode: "affected", ubuntuTests: [file], portedTests: [file] });
    expect(affectedOn("windows", [file])).toEqual([file]);
    expect(affectedOn("macos", [file])).toEqual([]);
    expect(affectedOn("ubuntu", [file])).toEqual([file]);
  });

  test("When ciAffectedArgs builds args per leg, Then every leg runs --parallel, and bad paths are rejected", () => {
    expect(ciAffectedArgs("ubuntu", ["test/workit-core/a.test.ts"])).toContain("--parallel");
    expect(ciAffectedArgs("macos", ["test/workit-core/a.test.ts"])).toContain("--parallel");
    expect(ciAffectedArgs("windows", ["test/workit-core/a.test.ts"])).toContain("--parallel");
    expect(ciAffectedArgs("ubuntu", [])).toBeNull();
    expect(ciAffectedArgs("ubuntu", ["../escape.test.ts"])).toBeNull();
    expect(ciAffectedArgs("unknown", ["test/workit-core/a.test.ts"])).toBeNull();
  });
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
