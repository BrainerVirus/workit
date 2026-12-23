import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkEvidence,
  evidenceLines,
  verdictEvidence,
} from "../../packages/workit-core/src/core/policy/check-evidence";
import { appendObserved } from "@/packages/workit-core/src/ledger";

const HEAD = "a".repeat(40);
const configured = ["test", "lint", "typecheck", "packaging", "check"];
const green = (name: string) => ({ name, head: HEAD, dirty: false, passed: true });

test("G a change that breaks only a packaging suite, T the unit tier alone never completes the evidence", () => {
  const local = ["test", "lint", "typecheck"].map(green);
  const doc = checkEvidence({ lane: "focused", head: HEAD, configured, local, ci: [] });
  expect(doc.needed.map((item) => item.name)).toEqual(["test", "lint", "typecheck", "packaging"]);
  expect(doc.satisfied).toBe(false);
  expect(doc.needed.find((item) => item.name === "packaging")?.status).toBe("missing");
});

test("G a failing local packaging run or red CI, T the evidence is failing, not satisfied", () => {
  const local = [
    ...["test", "lint", "typecheck"].map(green),
    { ...green("packaging"), passed: false },
  ];
  expect(
    checkEvidence({ lane: "full", head: HEAD, configured, local, ci: [] }).needed[3]?.status,
  ).toBe("failing");
  const red = checkEvidence({
    lane: "focused",
    head: HEAD,
    configured,
    local: ["test", "lint", "typecheck"].map(green),
    ci: [{ name: "Packaging tests", state: "failing" }],
  });
  expect(red.satisfied).toBe(false);
  expect(red.needed[3]).toMatchObject({ status: "failing", via: "ci" });
});

test("G a focused lane, T green CI covers a check; a full lane still needs the local run; stale or dirty runs never count", () => {
  const ci = [{ name: "packaging", state: "passing" as const }];
  const local = ["test", "lint", "typecheck"].map(green);
  expect(checkEvidence({ lane: "focused", head: HEAD, configured, local, ci }).satisfied).toBe(
    true,
  );
  expect(checkEvidence({ lane: "full", head: HEAD, configured, local, ci }).satisfied).toBe(false);
  const stale = ["test", "lint", "typecheck", "packaging"].map((name) => ({
    ...green(name),
    head: "b".repeat(40),
  }));
  expect(
    checkEvidence({ lane: "focused", head: HEAD, configured, local: stale, ci: [] }).satisfied,
  ).toBe(false);
  const dirty = ["test", "lint", "typecheck", "packaging"].map((name) => ({
    ...green(name),
    dirty: true,
  }));
  expect(
    checkEvidence({ lane: "full", head: HEAD, configured, local: dirty, ci: [] }).satisfied,
  ).toBe(false);
});

test("G a none or self lane, T no check run is needed", () => {
  for (const lane of ["none", "self"] as const)
    expect(checkEvidence({ lane, head: HEAD, configured, local: [], ci: [] })).toMatchObject({
      needed: [],
      satisfied: true,
    });
});

test("G this repo's real CI job names, T `lint` matches none, `test` the test gates, `packaging` the packaging job", () => {
  const names = [
    "fast checks",
    "PR title (commitlint)",
    "context budget growth",
    "ubuntu shard 1/4",
    "ubuntu packaging",
    "test (ubuntu-latest)",
    "test (macos-latest)",
    "test (windows-latest)",
  ];
  const matched = (check: string) =>
    names.filter(
      (name) =>
        checkEvidence({
          lane: "focused",
          head: HEAD,
          configured: [check],
          local: [],
          ci: [{ name, state: "passing" }],
        }).satisfied,
    );
  expect(matched("lint")).toEqual([]);
  expect(matched("test")).toEqual(names.filter((name) => name.startsWith("test (")));
  expect(matched("packaging")).toEqual(["ubuntu packaging"]);
});

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// #1170: a verifier was told to run, on the merge base, a check the base does not have.
test("G a red check the merge base does not configure, T it is new and stays failing, with no run on the base asked for", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-new-check-"));
  roots.push(root);
  const git = (...args: string[]) => {
    const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (run.status !== 0) throw new Error(run.stderr);
    return run.stdout.trim();
  };
  const commit = (checks: Record<string, string>, files: Record<string, string>) => {
    mkdirSync(path.join(root, ".workit"), { recursive: true });
    writeFileSync(path.join(root, ".workit/checks.json"), JSON.stringify({ checks }));
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const base = commit({ test: "bun test" }, { "a.ts": "a();\n" });
  git("switch", "-q", "-c", "feature/x");
  const head = commit({ test: "bun test", lint: "bun lint" }, { "a.ts": 'spawnSync("ls");\n' });
  for (const name of ["test", "lint"])
    appendObserved(root, {
      type: "check",
      actor: { host: "cli", session: null, agentId: null },
      configured: true,
      result: "failed",
      name,
      head,
    });
  const doc = verdictEvidence(root, { head, base: "main" });
  expect(doc.needed).toMatchObject([
    { name: "test", status: "failing", base: { sha: base, result: "missing" } },
    { name: "lint", status: "failing", base: { sha: base, result: "absent" } },
  ]);
  expect(evidenceLines(doc).at(-1)).toBe(
    `  x lint: failing (local); a new check, not configured on the merge base ${base.slice(0, 12)}`,
  );
});
