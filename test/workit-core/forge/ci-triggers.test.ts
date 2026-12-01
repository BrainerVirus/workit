import { describe, expect, test } from "bun:test";
import {
  workflowEvents,
  workflowRuns,
  type RunTarget,
} from "@/packages/workit-core/src/forge/ci-triggers";

// #1003: the `on:` reader behind CI presence. Every spelling GitHub accepts
// for the triggers must read the same; anything it cannot read runs.

const events = (text: string): string[] | null => {
  const map = workflowEvents(text);
  return map ? [...map.keys()].toSorted() : null;
};

describe("workflowEvents: the spellings of on:", () => {
  const cases: Array<[string, string, string[]]> = [
    ["plain scalar", "on: push\n", ["push"]],
    ["double-quoted scalar", 'on: "push"\n', ["push"]],
    ["single-quoted scalar", "on: 'push'\n", ["push"]],
    ["trailing comment", "on: push # every branch\n", ["push"]],
    ["flow list", "on: [push, pull_request]\n", ["pull_request", "push"]],
    ["quoted flow list", "on: ['push', \"pull_request\"]\n", ["pull_request", "push"]],
    ["flow list across lines", "on: [\n  push,\n  pull_request,\n]\n", ["pull_request", "push"]],
    ["block list", "on:\n  - push\n  - pull_request\n", ["pull_request", "push"]],
    ["block list at the key's column", "on:\n- push\njobs: {}\n", ["push"]],
    ["mapping", "on:\n  push:\n  pull_request:\n    branches: [main]\n", ["pull_request", "push"]],
    ["double-quoted keys", '"on":\n  "push":\n', ["push"]],
    ["single-quoted keys", "'on':\n  'push': {}\n", ["push"]],
    ["flow mapping", "on: {push: {branches: [main]}, pull_request}\n", ["pull_request", "push"]],
    [
      "comments and blank lines inside the block",
      "# CI\non: # triggers\n\n  # the push trigger\n  push: # all\n    branches: ['main'] # trunk\n",
      ["push"],
    ],
    [
      "on after other keys, jobs with block scalars after it",
      "name: CI\nenv:\n  A: '#not a comment'\non:\n  workflow_dispatch:\njobs:\n  t:\n    steps:\n      - run: |\n          git push\n",
      ["workflow_dispatch"],
    ],
    ["a document start marker", "---\non: push\n", ["push"]],
    ["CRLF line ends", "on:\r\n  push:\r\n", ["push"]],
  ];
  for (const [label, text, expected] of cases)
    test(label, () => {
      expect(events(text)).toEqual(expected);
    });

  test("a `git push` step or a key named push elsewhere is not a push trigger", () => {
    const text =
      "on: pull_request\njobs:\n  push:\n    steps:\n      - run: git push origin main\n";
    expect(events(text)).toEqual(["pull_request"]);
  });

  test("unreadable spellings read as null (the caller counts the workflow as running)", () => {
    expect(events("on: *triggers\n")).toBeNull();
    expect(events("on: !!str push\n")).toBeNull();
    expect(events("name: no trigger\n")).toBeNull();
    expect(events("on: [push\n")).toBeNull();
    expect(events("on:\n\tpush:\n")).toBeNull();
  });
});

describe("workflowRuns: filters as GitHub applies them", () => {
  const pr = (changed: string[] | null = ["src/a.ts"]): RunTarget => ({
    event: "pull_request",
    base: "main",
    head: "feature/x",
    changed,
  });
  const push = (branch: string, changed: string[] | null = ["src/a.ts"]): RunTarget => ({
    event: "push",
    branch,
    changed,
  });
  const runs = (text: string, target: RunTarget) => workflowRuns(text, target);

  test("branch globs: * stops at /, ** does not, ! excludes, last match wins", () => {
    const on = (patterns: string) => `on:\n  push:\n    branches: ${patterns}\n`;
    expect(runs(on("['release/*']"), push("release/1")).runs).toBe(true);
    expect(runs(on("['release/*']"), push("release/1/hotfix")).runs).toBe(false);
    expect(runs(on("['release/**']"), push("release/1/hotfix")).runs).toBe(true);
    expect(runs(on("['**', '!main']"), push("main")).runs).toBe(false);
    expect(runs(on("['**', '!main']"), push("dev")).runs).toBe(true);
    expect(runs(on("['!main', 'main']"), push("main")).runs).toBe(true);
    expect(runs(on("['v[12].x']"), push("v2.x")).runs).toBe(true);
    expect(runs(on("['v[12].x']"), push("v3.x")).runs).toBe(false);
    expect(runs(on("['ma?in']"), push("mxin")).runs).toBe(false);
    expect(runs(on("['ma?in']"), push("main")).runs).toBe(true);
  });

  test("paths: one admitted file runs it; paths-ignore runs it unless every file is ignored", () => {
    const paths = "on:\n  pull_request:\n    paths:\n      - 'src/**'\n      - '!src/**/*.md'\n";
    expect(runs(paths, pr(["src/deep/a.ts"])).runs).toBe(true);
    expect(runs(paths, pr(["src/deep/a.md"]))).toEqual({ runs: false, why: "paths filter" });
    expect(runs(paths, pr(["docs/a.ts", "src/a.ts"])).runs).toBe(true);
    const ignore = "on:\n  pull_request:\n    paths-ignore: ['docs/**', '*.md']\n";
    expect(runs(ignore, pr(["docs/x/y.txt", "README.md"])).runs).toBe(false);
    expect(runs(ignore, pr(["docs/x.txt", "src/a.ts"])).runs).toBe(true);
    // A nested .md is not matched by `*.md` (no /), so it is not ignored.
    expect(runs(ignore, pr(["a/README.md"])).runs).toBe(true);
  });

  test("unknown changed files, or filters GitHub would refuse, count as running", () => {
    expect(runs("on:\n  pull_request:\n    paths: [src/**]\n", pr(null)).runs).toBe(true);
    const both = "on:\n  pull_request:\n    branches: [x]\n    branches-ignore: [main]\n";
    expect(runs(both, pr()).runs).toBe(true);
    expect(runs("on:\n  pull_request:\n    branches: {a: b}\n", pr()).runs).toBe(true);
  });

  test("pull_request types: only opened, synchronize or reopened run for a new head", () => {
    const typed = (types: string) => `on:\n  pull_request:\n    types: ${types}\n`;
    expect(runs(typed("[opened, synchronize]"), pr()).runs).toBe(true);
    expect(runs(typed("[labeled, closed]"), pr())).toEqual({ runs: false, why: "types filter" });
    expect(runs(typed("closed"), pr()).runs).toBe(false);
  });

  test("a PR counts push runs on its head branch; a push target ignores pull_request", () => {
    expect(runs("on:\n  push:\n    branches: [feature/*]\n", pr()).runs).toBe(true);
    expect(runs("on: pull_request\n", push("main"))).toEqual({
      runs: false,
      why: "no push trigger",
    });
    expect(runs("on: [pull_request_target]\n", pr()).runs).toBe(true);
    expect(runs("on: merge_group\n", pr())).toEqual({
      runs: false,
      why: "no pull_request or push trigger",
    });
  });

  test("the reasons of every skipped trigger are named", () => {
    const text = "on:\n  pull_request:\n    paths: [docs/**]\n  push:\n    branches: [main]\n";
    expect(runs(text, pr())).toEqual({ runs: false, why: "paths filter, branches filter" });
  });
});
