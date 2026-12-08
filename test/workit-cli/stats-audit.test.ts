// `workit stats --audit` (#1051, docs/specs/stats.md): a temp clone whose
// ledger is written per test, the forge list swapped through statsDeps, and
// the human and --json outputs read back.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { statsDeps } from "@/packages/workit-cli/src/verbs/stats";
import type { ForgeMerged } from "@/packages/workit-core/src/stats/audit";

const WINDOW = ["--since", "2026-12-01", "--until", "2026-12-07"];
const IN = "2026-12-03T10:00:00.000Z";

const realMerged = statsDeps.merged;
const dirs: string[] = [];
afterEach(() => {
  statsDeps.merged = realMerged;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A clone (a bare `.git` dir is enough to resolve) whose ledger holds `rows`. */
const clone = (rows: object[]): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-stats-audit-"));
  dirs.push(root);
  const ledgerDir = path.join(root, "repo", ".git", "workit", "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(
    path.join(ledgerDir, "ledger.jsonl"),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  return path.join(root, "repo");
};

const verdict = (id: string, head: string, extra: object = {}) => ({
  id,
  at: IN,
  type: "verdict",
  kind: "live",
  head,
  self: false,
  ...extra,
});
const merged = (pr: number, head: string, verdictId: string | null, lane = "full") => ({
  id: `m${pr}`,
  at: IN,
  type: "pr.merged",
  pr,
  head,
  verdictId,
  lane,
});

const audit = async (cwd: string, forge: ForgeMerged, json = false) => {
  statsDeps.merged = () => forge;
  let stdout = "";
  let stderr = "";
  const code = await main(["stats", "--audit", ...WINDOW, ...(json ? ["--json"] : [])], {
    cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const prs = (...list: [number, string][]): ForgeMerged => ({
  prs: list.map(([number, head]) => ({ number, head, mergedAt: IN })),
  truncated: false,
});

test("Given merged PRs each with a pr.merged row and a non-author verdict at the PR head, When `workit stats --audit` runs, Then coverage is 100% with n shown", async () => {
  const cwd = clone([
    verdict("v1", "aaa"),
    verdict("v2", "bbb"),
    merged(1, "aaa", "v1"),
    merged(2, "bbb", "v2"),
  ]);
  const run = await audit(cwd, prs([1, "aaa"], [2, "bbb"]));
  expect(run.code).toBe(0);
  expect(run.stdout).toContain(
    "100.0% carry a non-author verdict the gate accepted at the merged head (2/2 judged; n 2 merged on the forge)",
  );
  expect(run.stdout).toContain("verdict kinds: live 2");
});

test("Given a PR merged outside Workit, one with only a self verdict and one that merged a head the gate never read, When the audit runs, Then each is listed by class, the rate excludes them, and a verdict the gate carried to the merged head counts as covered", async () => {
  const cwd = clone([
    verdict("v1", "aaa"),
    verdict("v3", "ccc", { self: true }),
    verdict("v4", "old"),
    verdict("v6", "pushed-before"),
    merged(1, "aaa", "v1"),
    merged(3, "ccc", "v3"),
    // The gate judged ddd and accepted v4 carried to it.
    merged(4, "ddd", "v4"),
    merged(5, "eee", null, "none"),
    // The gate read pushed-before; the forge merged fff.
    merged(6, "pushed-before", "v6"),
  ]);
  const run = await audit(
    cwd,
    prs([1, "aaa"], [2, "bbb"], [3, "ccc"], [4, "ddd"], [5, "eee"], [6, "fff"]),
  );
  expect(run.code).toBe(0);
  expect(run.stdout).toContain(
    "40.0% carry a non-author verdict the gate accepted at the merged head (2/5 judged; n 6",
  );
  expect(run.stdout).toContain("  outside_workit 1: #2\n");
  expect(run.stdout).toContain("  self_only 1: #3\n");
  expect(run.stdout).toContain("  head_mismatch 1: #6\n");
  expect(run.stdout).toContain("  covered 2: fresh 1 (verdict on the merged head), carried 1");
  expect(run.stdout).toContain("  exempt (lane none) 1: #5\n");
  expect(run.stdout).toContain("  no_verdict 0\n");
});

test("Given the forge cannot be read, When the audit runs, Then it prints the ledger-only rate and says the denominator is unknown", async () => {
  const cwd = clone([verdict("v1", "aaa"), merged(1, "aaa", "v1"), merged(2, "bbb", null)]);
  const run = await audit(cwd, { error: "gh: not logged in" });
  expect(run.code).toBe(0);
  expect(run.stdout).toContain(
    "ledger-only rate 50.0% (1/2 judged over n 2 pr.merged rows); denominator unknown: the forge could not be read (gh: not logged in)",
  );
  const json = JSON.parse((await audit(cwd, { error: "gh: not logged in" }, true)).stdout);
  expect(json.data.audit).toMatchObject({ denominator: "unknown", n: 2, rate: 0.5 });
});

test("Given a busy week, When `workit stats --audit --json` runs, Then stdout is one envelope under 2,000 bytes", async () => {
  // 80 merged PRs: 40 covered, 10 of each miss class, 10 exempt.
  const rows: object[] = [];
  const list: [number, string][] = [];
  for (let pr = 1000; pr < 1080; pr += 1) {
    const head = `${pr}`.padStart(40, "a");
    list.push([pr, head]);
    const slot = pr % 8;
    if (slot === 0) continue; // outside Workit
    // Slot 1: the gate read and judged "moved", a head the forge did not merge.
    const judged = slot === 1 ? "moved" : head;
    rows.push(verdict(`v${pr}`, judged, { self: slot === 2 }));
    rows.push(merged(pr, judged, slot === 3 ? null : `v${pr}`, slot === 4 ? "none" : "full"));
  }
  const run = await audit(clone(rows), prs(...list), true);
  expect(run.code).toBe(0);
  expect(run.stdout.trim().split("\n")).toHaveLength(1);
  const doc = JSON.parse(run.stdout);
  expect(doc.data.audit.n).toBe(80);
  for (const miss of Object.values(doc.data.audit.misses)) expect(miss).toHaveLength(10);
  expect(Buffer.byteLength(run.stdout)).toBeLessThan(2000);
});

test("Given a cwd outside any clone, When the audit runs, Then it exits 2 naming the cwd", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-stats-audit-none-"));
  dirs.push(root);
  const run = await audit(root, prs());
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("is not inside a git clone");
});
