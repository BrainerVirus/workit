// `workit stats --audit` core (#1051, docs/specs/stats.md): a ledger written
// per test, classified against a forge list, and the forges' merged-PR lists
// read through a fake gh/glab runner.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliRun, ForgeRunner } from "@/packages/workit-core/src/forge/exec";
import { createGitHubForge } from "@/packages/workit-core/src/forge/github";
import { createGitLabForge } from "@/packages/workit-core/src/forge/gitlab";
import { computeAudit, scanAudit } from "@/packages/workit-core/src/stats/audit";

const WINDOW = {
  sinceMs: Date.parse("2026-12-01T00:00:00Z"),
  untilMs: Date.parse("2026-12-08T00:00:00Z"),
};
const IN = "2026-12-03T10:00:00.000Z";
const BEFORE = "2026-11-20T10:00:00.000Z";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ledger = (rows: object[]): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workit-audit-"));
  dirs.push(dir);
  const file = path.join(dir, "ledger.jsonl");
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return file;
};

const verdict = (id: string, head: string, extra: object = {}) => ({
  v: 1,
  id,
  at: BEFORE,
  type: "verdict",
  kind: "unit",
  result: "tests-verified",
  head,
  self: false,
  ...extra,
});
const merged = (pr: number, head: string, verdictId: string | null, extra: object = {}) => ({
  v: 1,
  id: `m${pr}`,
  at: IN,
  type: "pr.merged",
  pr,
  head,
  verdictId,
  lane: "full",
  ...extra,
});
const forgePr = (number: number, head: string) => ({ number, head, mergedAt: IN });

describe("computeAudit", () => {
  test("every merged PR with a pr.merged row and a non-author verdict at its head: 100%, n shown", () => {
    const file = ledger([
      verdict("v1", "aaa"),
      verdict("v2", "bbb", { kind: "live" }),
      merged(1, "aaa", "v1"),
      merged(2, "bbb", "v2"),
    ]);
    const audit = computeAudit(
      scanAudit(file, WINDOW),
      { prs: [forgePr(1, "aaa"), forgePr(2, "bbb")], truncated: false },
      WINDOW,
    );
    expect(audit).toMatchObject({
      denominator: "forge",
      n: 2,
      covered: { total: 2, fresh: 2, carried: 0 },
      rate: 1,
    });
    expect(audit.kinds).toEqual({ unit: 1, live: 1 });
    expect(Object.values(audit.misses).flat()).toEqual([]);
  });

  test("outside Workit, self only and a head the gate never read are misses; a verdict the gate carried to the merged head is covered", () => {
    const file = ledger([
      verdict("v1", "aaa"),
      verdict("v3", "ccc", { self: true }),
      verdict("v4", "old"),
      verdict("v5", "eee"),
      merged(1, "aaa", "v1"),
      merged(3, "ccc", "v3"),
      // The gate judged ddd and accepted v4 carried to it.
      merged(4, "ddd", "v4"),
      // The gate judged eee, but the forge reports fff merged.
      merged(5, "eee", "v5"),
      merged(6, "ggg", null),
    ]);
    const audit = computeAudit(
      scanAudit(file, WINDOW),
      {
        prs: [2, 3, 4, 5, 6, 1].map((n) =>
          forgePr(n, { 1: "aaa", 2: "bbb", 3: "ccc", 4: "ddd", 5: "fff", 6: "ggg" }[n] ?? ""),
        ),
        truncated: false,
      },
      WINDOW,
    );
    expect(audit.misses).toEqual({
      outside_workit: [2],
      no_verdict: [6],
      self_only: [3],
      head_mismatch: [5],
    });
    expect(audit).toMatchObject({ n: 6, covered: { total: 2, fresh: 1, carried: 1 }, rate: 0.333 });
  });

  test("lane none is exempt and a pre-lane row without a verdict is unknown, neither a miss", () => {
    const file = ledger([
      verdict("v1", "aaa"),
      merged(1, "aaa", "v1"),
      merged(2, "bbb", null, { lane: "none" }),
      { ...merged(3, "ccc", null), lane: undefined },
    ]);
    const audit = computeAudit(
      scanAudit(file, WINDOW),
      { prs: [forgePr(1, "aaa"), forgePr(2, "bbb"), forgePr(3, "ccc")], truncated: false },
      WINDOW,
    );
    expect(audit.exempt).toEqual([2]);
    expect(audit.unknownPreLane).toEqual([3]);
    expect(Object.values(audit.misses).flat()).toEqual([]);
    expect(audit).toMatchObject({ n: 3, covered: { total: 1 }, rate: 1 });
  });

  test("an unreadable forge leaves the ledger's rows in the window and an unknown denominator", () => {
    const file = ledger([
      verdict("v1", "aaa"),
      merged(1, "aaa", "v1"),
      merged(2, "bbb", null),
      { ...merged(9, "zzz", null), at: BEFORE },
    ]);
    const audit = computeAudit(scanAudit(file, WINDOW), { error: "gh: not logged in" }, WINDOW);
    expect(audit).toMatchObject({
      denominator: "unknown",
      forgeError: "gh: not logged in",
      n: 2,
      covered: { total: 1 },
      rate: 0.5,
    });
    expect(audit.misses.no_verdict).toEqual([2]);
    expect(audit.misses.outside_workit).toEqual([]);
  });

  test("override rows count only inside the window; a missing ledger reads as empty", () => {
    const file = ledger([
      { v: 1, id: "o1", at: IN, type: "merge.unverified" },
      { v: 1, id: "o2", at: IN, type: "merge.waived" },
      { v: 1, id: "o3", at: BEFORE, type: "merge.waived" },
      { v: 1, id: "o4", at: IN, type: "merge.unreported_ok" },
    ]);
    expect(scanAudit(file, WINDOW).overrides).toEqual({
      "merge.unverified": 1,
      "merge.waived": 1,
      "merge.unreported_ok": 1,
    });
    expect(scanAudit(null, WINDOW).merged.size).toBe(0);
    expect(
      scanAudit(path.join(os.tmpdir(), "workit-audit-missing.jsonl"), WINDOW).merged.size,
    ).toBe(0);
  });
});

const run = (stdout: string): CliRun => ({
  status: 0,
  stdout,
  stderr: "",
  timedOut: false,
  missing: false,
});

describe("forge mergedPrs", () => {
  const since = "2026-12-01T00:00:00.000Z";
  const until = "2026-12-08T00:00:00.000Z";

  test("GitHub searches merged PRs by date, pages, and drops those outside the exact window", () => {
    const calls: string[][] = [];
    const pages = [
      {
        pageInfo: { hasNextPage: true, endCursor: "C1" },
        nodes: [
          { number: 7, headRefOid: "h7", mergedAt: "2026-12-02T00:00:00Z" },
          { number: 8, headRefOid: "h8", mergedAt: "2026-12-08T00:00:00Z" },
        ],
      },
      {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ number: 9, headRefOid: "h9", mergedAt: "2026-12-07T23:59:59Z" }],
      },
    ];
    const runner: ForgeRunner = (_bin, args) => {
      calls.push([...args]);
      return run(JSON.stringify({ data: { search: pages[calls.length - 1] } }));
    };
    const forge = createGitHubForge({ apiHost: "github.com", repo: "o/r", runner });
    const list = forge.mergedPrs(since, until);
    expect(list).toEqual({
      ok: true,
      data: {
        prs: [
          { number: 7, head: "h7", mergedAt: "2026-12-02T00:00:00Z" },
          { number: 9, head: "h9", mergedAt: "2026-12-07T23:59:59Z" },
        ],
        truncated: false,
      },
    });
    expect(calls[0]).toContain(
      "q=repo:o/r is:pr is:merged merged:2026-12-01T00:00:00Z..2026-12-08T00:00:00Z",
    );
    expect(calls[1]).toContain("after=C1");
  });

  test("GitLab lists merged MRs updated since the start and keeps those merged in the window", () => {
    const calls: string[][] = [];
    const runner: ForgeRunner = (_bin, args) => {
      calls.push([...args]);
      return run(
        JSON.stringify([
          { iid: 3, sha: "s3", merged_at: "2026-12-04T00:00:00Z" },
          { iid: 4, sha: "s4", merged_at: "2026-11-30T00:00:00Z" },
        ]),
      );
    };
    const forge = createGitLabForge({ apiHost: "gitlab.com", repo: "g/p", runner });
    const list = forge.mergedPrs(since, until);
    expect(list).toEqual({
      ok: true,
      data: {
        prs: [{ number: 3, head: "s3", mergedAt: "2026-12-04T00:00:00Z" }],
        truncated: false,
      },
    });
    expect(calls[0].join(" ")).toContain(
      "merge_requests?state=merged&updated_after=2026-12-01T00%3A00%3A00.000Z",
    );
  });
});
