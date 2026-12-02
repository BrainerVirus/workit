import { describe, expect, test } from "bun:test";
import { releaseCiVerdict, workflowRunsOnTag } from "@/packages/workit-core/src/core/release-tag";
import type { RefChecks } from "@/packages/workit-core/src/forge/types";

// #1010/#1006: whether a tag push starts a release workflow (so `release tag
// --wait` has something to watch), and trunkCi if-present on a trunk no CI
// runs on.

describe("workflowRunsOnTag", () => {
  test.each([
    ["on: push\n", "v1.0.0", true],
    ["on: [pull_request, push]\n", "v1.0.0", true],
    ["on: pull_request\n", "v1.0.0", false],
    ["on:\n  - pull_request\n  - create\n", "1.0.0", true],
    ["on:\n  push:\n    branches: [main]\n", "v1.0.0", false],
    ["on:\n  push:\n    branches: [main]\n    tags: ['v*']\n", "v1.0.0", true],
    ["on:\n  push:\n    tags:\n      - 'v*'\n", "8.4.28-1", false],
    ["on:\n  push:\n    tags:\n      - '*'\n", "8.4.28-1", true],
    ["on:\n  push:\n    tags-ignore: ['*-rc*']\n", "1.0.0-rc1", false],
    ["on:\n  push:\n    tags-ignore: ['*-rc*']\n", "1.0.0", true],
    ["on:\n  push:\n    paths: ['src/**']\n", "1.0.0", true],
    ["on:\n  push:\n    tags: ['v*', '!v0*']\n", "v0.1.0", false],
    ["# release\non:\n  workflow_dispatch:\n  release:\n    types: [published]\n", "v1", false],
    ["name: x\njobs: {}\n", "v1", false],
  ] as const)("Given %j, When %s is pushed, Then it runs: %p", (text, tag, runs) => {
    expect(workflowRunsOnTag(text, tag)).toBe(runs);
  });

  test.each([
    ["an unindented block list", "on:\n  push:\n    tags:\n    - 'v*'\njobs: {}\n", true],
    [
      "an unindented list after branches",
      "on:\n  push:\n    branches:\n    - main\n    tags:\n    - v*\n",
      true,
    ],
    ["an anchored list", "on:\n  push:\n    tags: &t\n      - 'v*'\n", true],
    ["an anchored push", "on:\n  push: &p\n    tags: ['v*']\n", true],
    ["a multi-line flow list", "on:\n  push:\n    tags: [\n      'v*'\n    ]\n", true],
    ["a multi-line flow list it misses", "on:\n  push:\n    tags: [\n      'x*',\n    ]\n", false],
    ["an unindented event list", "on:\n- pull_request\n- push\njobs: {}\n", true],
    ["a multi-line event list", "on: [\n  pull_request,\n  push\n]\n", true],
  ] as const)("Given %s, When v1.2.3 is pushed, Then it runs: %p", (_name, text, runs) => {
    expect(workflowRunsOnTag(text, "v1.2.3")).toBe(runs);
  });

  test("Given a shape it cannot follow (an alias, an unclosed flow list, a pattern that is no regex), Then the answer is unknown and nothing throws", () => {
    for (const text of [
      "on:\n  push:\n    tags: *t\n",
      "on:\n  push:\n    tags: [\n      'v*'\n",
      "on:\n  push:\n    tags:\n      - 'v[z-a]'\n",
      "on:\n  push:\n    tags-ignore: ['[z-a]*']\n",
      "on: *events\n",
    ])
      expect(workflowRunsOnTag(text, "v1.2.3")).toBeNull();
  });

  test("Given a flow-mapping push it does not follow, Then the answer is unknown, never false", () => {
    expect(workflowRunsOnTag("on:\n  push: {tags: ['v*']}\n", "v1.0.0")).toBeNull();
    expect(workflowRunsOnTag("on: {push: {}}\n", "v1.0.0")).toBeNull();
  });
});

describe("releaseCiVerdict under trunkCi", () => {
  const plan = {
    tag: "v1.2.3",
    target: "a".repeat(40),
    remote: "origin",
    production: "main",
    at: "origin/main",
  };
  const empty: RefChecks = { sha: plan.target, checks: [] } as unknown as RefChecks;
  const pending = {
    sha: plan.target,
    checks: [{ name: "ci", state: "pending" }],
  } as unknown as RefChecks;

  test("Given if-present and an empty set where no CI runs, Then the tip is green with the reason", () => {
    const verdict = releaseCiVerdict(empty, plan, undefined, {
      mode: "if-present",
      presence: { configured: false, why: "GitHub Actions started no run on aaaa" },
    });
    expect(verdict).toMatchObject({ green: true, passing: 0 });
    expect(verdict.green && verdict.noCi).toContain("the tag's own workflow is the gate");
  });

  test("Given if-present and an empty set where CI presence is unknown or true, Then it is refused ci_unknown", () => {
    for (const configured of [null, true]) {
      const verdict = releaseCiVerdict(empty, plan, undefined, {
        mode: "if-present",
        presence: { configured, why: "x" },
      });
      expect(verdict).toMatchObject({ green: false, reason: "ci_unknown" });
    }
  });

  test("Given if-present and pending CI, Then it is refused ci_pending", () => {
    const verdict = releaseCiVerdict(pending, plan, undefined, {
      mode: "if-present",
      presence: { configured: false, why: "x" },
    });
    expect(verdict).toMatchObject({ green: false, reason: "ci_pending" });
  });

  test("Given required and an empty set where no CI runs, Then it is refused ci_unknown", () => {
    const verdict = releaseCiVerdict(empty, plan, undefined, {
      mode: "required",
      presence: { configured: false, why: "x" },
    });
    expect(verdict).toMatchObject({ green: false, reason: "ci_unknown" });
  });

  test("Given no release workflow, Then a pending verdict suggests ci wait --branch, not --wait", () => {
    const verdict = releaseCiVerdict(pending, plan, undefined, {
      mode: "required",
      presence: null,
      releaseWorkflow: false,
    });
    expect(!verdict.green && verdict.unblock).toStartWith("workit ci wait --branch main");
  });
});
