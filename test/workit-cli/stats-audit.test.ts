// `workit stats --audit` (#1051, docs/specs/stats.md): a temp clone whose
// ledger is written per test, the forge list swapped through statsDeps, and
// the human and --json outputs read back.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { statsDeps } from "@/packages/workit-cli/src/verbs/stats";
import type { CommitStatus } from "@/packages/workit-core/src/forge/types";
import type { ForgeCommitStatuses, ForgeMerged } from "@/packages/workit-core/src/stats/audit";
import { replayRunner, replyError } from "@/test/shared/helpers/forge-replay";

const WINDOW = ["--since", "2026-12-01", "--until", "2026-12-07"];
const IN = "2026-12-03T10:00:00.000Z";

const realMerged = statsDeps.merged;
const realCommitStatuses = statsDeps.commitStatuses;
const realRunner = forgeDeps.runner;
const dirs: string[] = [];
afterEach(() => {
  statsDeps.merged = realMerged;
  statsDeps.commitStatuses = realCommitStatuses;
  forgeDeps.runner = realRunner;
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

/** A clone with no local ledger (as on a CI runner). */
const cloneWithoutLedger = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-stats-audit-noledger-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  return repo;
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

const audit = async (
  cwd: string,
  forge: ForgeMerged,
  json = false,
  extraArgs: string[] = [],
  statuses?: ForgeCommitStatuses,
) => {
  statsDeps.merged = () => forge;
  if (statuses) statsDeps.commitStatuses = () => statuses;
  let stdout = "";
  let stderr = "";
  const code = await main(
    ["stats", "--audit", ...WINDOW, ...extraArgs, ...(json ? ["--json"] : [])],
    {
      cwd,
      env: process.env,
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    },
  );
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

const verdictStatus = (description: string): CommitStatus => ({
  context: "workit/verdict",
  state: "success",
  description,
});

test("Given a local ledger is present, When `workit stats --audit` runs without --source, Then it uses the local ledger authoritatively and never queries commit statuses", async () => {
  let statusCalls = 0;
  statsDeps.commitStatuses = () => {
    statusCalls += 1;
    return { bySha: new Map() };
  };
  const cwd = clone([verdict("v1", "aaa"), merged(1, "aaa", "v1")]);
  const run = await audit(cwd, prs([1, "aaa"]));
  expect(run.code).toBe(0);
  expect(statusCalls).toBe(0);
  expect(run.stdout.split("\n")[0]).toBe("verdict audit: 1/1 merged PRs covered");
  expect(run.stdout).toContain("source: local ledger (authoritative)");
  const jsonRun = await audit(cwd, prs([1, "aaa"]), true);
  expect(JSON.parse(jsonRun.stdout).data.audit.source).toBe("ledger");
});

test("Given no local ledger, When `workit stats --audit` runs, Then it falls back to forge commit statuses, names the source explicitly, counts covered vs gaps, and classifies pre-status PRs as unknown_pre_status", async () => {
  const cwd = cloneWithoutLedger();
  const forge: ForgeMerged = {
    prs: [
      { number: 10, head: "h10", mergedAt: "2026-12-01T10:00:00.000Z" },
      { number: 11, head: "h11", mergedAt: "2026-12-02T10:00:00.000Z" },
      { number: 12, head: "h12", mergedAt: "2026-12-03T10:00:00.000Z" },
      { number: 13, head: "h13", mergedAt: "2026-12-04T10:00:00.000Z" },
    ],
    truncated: false,
  };
  const statuses: ForgeCommitStatuses = {
    bySha: new Map([
      ["h10", []],
      ["h11", [verdictStatus("verdict v11 kind=live result=verified lane=full fresh")]],
      ["h12", []],
      ["h13", [verdictStatus("verdict none lane=full unverified")]],
    ]),
  };
  const run = await audit(cwd, forge, false, [], statuses);
  expect(run.code).toBe(0);
  expect(run.stdout.split("\n")[0]).toBe("verdict audit: 1/3 merged PRs covered");
  expect(run.stdout).toContain("source: forge commit statuses (attestation, not ledger proof)");
  expect(run.stdout).toContain("  outside_workit 1: #12\n");
  expect(run.stdout).toContain("  no_verdict 1: #13\n");
  expect(run.stdout).toContain("  unknown_pre_status 1: #10\n");

  const jsonRun = await audit(cwd, forge, true, [], statuses);
  expect(jsonRun.code).toBe(0);
  const doc = JSON.parse(jsonRun.stdout);
  expect(doc.data.audit).toMatchObject({
    source: "commit-statuses",
    denominator: "forge",
    n: 4,
    covered: { total: 1, fresh: 1, carried: 0 },
    rate: 0.333,
    unknownPreStatus: [10],
    misses: { outside_workit: [12], no_verdict: [13], self_only: [], head_mismatch: [] },
  });
});

test("Given a local ledger is present, When `--source statuses` is passed, Then it audits via forge commit statuses instead of the ledger", async () => {
  const cwd = clone([verdict("v1", "aaa"), merged(1, "aaa", "v1")]);
  const statuses: ForgeCommitStatuses = {
    bySha: new Map([
      ["aaa", [verdictStatus("verdict v1 kind=unit result=verified lane=full carried")]],
    ]),
  };
  const run = await audit(cwd, prs([1, "aaa"]), false, ["--source", "statuses"], statuses);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("source: forge commit statuses (attestation, not ledger proof)");
  expect(run.stdout).toContain("  covered 1: fresh 0 (verdict on the merged head), carried 1");
});

test("Given invalid --source or --source without --audit, When `workit stats` runs, Then it exits 2", async () => {
  const cwd = cloneWithoutLedger();
  const bad = await audit(cwd, prs(), false, ["--source", "bogus"]);
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain("--source takes ledger or statuses");

  let stderr = "";
  const noAudit = await main(["stats", "--source", "statuses"], {
    cwd,
    env: process.env,
    stdout: () => {},
    stderr: (text) => void (stderr += text),
  });
  expect(noAudit).toBe(2);
  expect(stderr).toContain("--source is only used with --audit");
});

test("Given no local ledger and a real GitHub forge replay where a prior PR before the window carried workit/verdict, When `workit stats --audit` runs, Then an uncovered PR at the start of the window is outside_workit", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-stats-audit-replay-"));
  dirs.push(root);
  const cwd = path.join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) =>
    expect(
      Bun.spawnSync(["git", ...args], { cwd, env: process.env, timeout: 15_000 }).exitCode,
    ).toBe(0);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/workit.git");

  const shaPrev = "1111111111111111111111111111111111111111";
  const shaGap = "2222222222222222222222222222222222222222";
  const shaGood = "3333333333333333333333333333333333333333";

  forgeDeps.runner = replayRunner({
    "GET repos/acme/workit": JSON.stringify({ id: 1, parent: null }),
    'graphql status {"q":"repo:acme/workit is:pr is:merged merged:2026-12-01T00:00:00Z..2026-12-08T00:00:00Z"}':
      JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { number: 20, headRefOid: shaGap, mergedAt: "2026-12-01T12:00:00Z" },
              { number: 21, headRefOid: shaGood, mergedAt: "2026-12-02T12:00:00Z" },
            ],
          },
        },
      }),
    'graphql status {"q":"repo:acme/workit is:pr is:merged merged:2026-11-01T00:00:00Z..2026-12-01T00:00:00Z"}':
      JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ number: 19, headRefOid: shaPrev, mergedAt: "2026-11-28T12:00:00Z" }],
          },
        },
      }),
    [`GET repos/acme/workit/commits/${shaGap}/statuses?per_page=100`]: JSON.stringify([]),
    [`GET repos/acme/workit/commits/${shaGood}/statuses?per_page=100`]: JSON.stringify([
      {
        context: "workit/verdict",
        state: "success",
        description: "verdict v21 kind=live result=verified lane=full fresh",
      },
    ]),
    [`GET repos/acme/workit/commits/${shaPrev}/statuses?per_page=100`]: JSON.stringify([
      {
        context: "workit/verdict",
        state: "success",
        description: "verdict v19 kind=live result=verified lane=full fresh",
      },
    ]),
  });

  let stdout = "";
  let stderr = "";
  const code = await main(["stats", "--audit", ...WINDOW, "--json"], {
    cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  expect(code, stderr).toBe(0);
  const doc = JSON.parse(stdout);
  expect(doc.data.audit).toMatchObject({
    source: "commit-statuses",
    denominator: "forge",
    n: 2,
    covered: { total: 1, fresh: 1, carried: 0 },
    rate: 0.5,
    unknownPreStatus: [],
    unreadable: [],
    misses: { outside_workit: [20], no_verdict: [], self_only: [], head_mismatch: [] },
  });
});

test("Given a non-fatal commitStatuses error on a later PR, When `workit stats --audit` runs, Then lookback still classifies the earliest uncovered PR and marks only the failed PR unreadable", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-stats-audit-partial-"));
  dirs.push(root);
  const cwd = path.join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) =>
    expect(
      Bun.spawnSync(["git", ...args], { cwd, env: process.env, timeout: 15_000 }).exitCode,
    ).toBe(0);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/workit.git");

  const shaPrev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const shaGap = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const shaGood = "cccccccccccccccccccccccccccccccccccccccc";
  const shaBad = "dddddddddddddddddddddddddddddddddddddddd";

  forgeDeps.runner = replayRunner({
    "GET repos/acme/workit": JSON.stringify({ id: 1, parent: null }),
    'graphql status {"q":"repo:acme/workit is:pr is:merged merged:2026-12-01T00:00:00Z..2026-12-08T00:00:00Z"}':
      JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { number: 30, headRefOid: shaGap, mergedAt: "2026-12-01T12:00:00Z" },
              { number: 31, headRefOid: shaGood, mergedAt: "2026-12-02T12:00:00Z" },
              { number: 32, headRefOid: shaBad, mergedAt: "2026-12-03T12:00:00Z" },
            ],
          },
        },
      }),
    'graphql status {"q":"repo:acme/workit is:pr is:merged merged:2026-11-01T00:00:00Z..2026-12-01T00:00:00Z"}':
      JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ number: 29, headRefOid: shaPrev, mergedAt: "2026-11-28T12:00:00Z" }],
          },
        },
      }),
    [`GET repos/acme/workit/commits/${shaGap}/statuses?per_page=100`]: JSON.stringify([]),
    [`GET repos/acme/workit/commits/${shaGood}/statuses?per_page=100`]: JSON.stringify([
      {
        context: "workit/verdict",
        state: "success",
        description: "verdict v31 kind=live result=verified lane=full fresh",
      },
    ]),
    [`GET repos/acme/workit/commits/${shaBad}/statuses?per_page=100`]: replyError(
      "gh: No commit found for SHA (HTTP 422)",
    ),
    [`GET repos/acme/workit/commits/${shaPrev}/statuses?per_page=100`]: JSON.stringify([
      {
        context: "workit/verdict",
        state: "success",
        description: "verdict v29 kind=live result=verified lane=full fresh",
      },
    ]),
  });

  let stdout = "";
  let stderr = "";
  const code = await main(["stats", "--audit", ...WINDOW, "--json"], {
    cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  expect(code, stderr).toBe(0);
  const doc = JSON.parse(stdout);
  expect(doc.data.audit).toMatchObject({
    source: "commit-statuses",
    denominator: "forge",
    n: 3,
    covered: { total: 1, fresh: 1, carried: 0 },
    rate: 0.5,
    unknownPreStatus: [],
    unreadable: [32],
    misses: { outside_workit: [30], no_verdict: [], self_only: [], head_mismatch: [] },
  });
  expect(doc.data.audit.statusError).toContain("HTTP 422");
});
