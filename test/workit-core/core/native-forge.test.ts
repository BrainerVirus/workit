import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { nativeCiWait, nativePrStatus } from "@workit-dev/core/src/core/native-ops";
import {
  readiness,
  type Readiness,
  type ReadinessInput,
} from "@workit-dev/core/src/forge/readiness";
import {
  babysitAction,
  blockersOf,
  nextAction,
  pollDelay,
  type NextInput,
} from "@workit-dev/core/src/forge/report";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const FIXTURE_PATH = path.join(REPO_ROOT, "test", "fixtures", "forge-readiness.json");

type Fixture = {
  readiness: {
    name: string;
    input: ReadinessInput;
    expected: { state: string; reason: string };
  }[];
  next: {
    name: string;
    input: Omit<NextInput, "ci"> & { ci: { state: string; reason: string } };
    expectedNext: string;
    expectedBabysit: string | null;
    expectedReasons: string[];
  }[];
  pollDelay: { intervalMs: number; poll: number; expected: number }[];
};

const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as Fixture;

describe("forge-readiness shared fixture parity (wk-core::forge <-> TypeScript)", () => {
  test("readiness matches every fixture case", () => {
    expect(fixture.readiness.length).toBeGreaterThanOrEqual(8);
    for (const entry of fixture.readiness) {
      const actual = readiness(entry.input);
      expect(actual.state as string).toBe(entry.expected.state);
      expect(actual.reason as string).toBe(entry.expected.reason);
    }
  });

  test("blockersOf, nextAction, and babysitAction match every fixture case", () => {
    expect(fixture.next.length).toBeGreaterThanOrEqual(6);
    for (const entry of fixture.next) {
      const ci = (
        entry.input.ci.state === "ready"
          ? { state: "ready", head: null, reason: entry.input.ci.reason }
          : entry.input.ci.state === "failed"
            ? { state: "failed", reason: entry.input.ci.reason }
            : { state: "waiting", reason: entry.input.ci.reason }
      ) as Readiness;
      const input: NextInput = { ...entry.input, ci };
      const blockers = blockersOf(input);
      expect(blockers.map((b) => b.reason)).toEqual(entry.expectedReasons);
      const next = nextAction(input);
      expect(next as string).toBe(entry.expectedNext);
      const babysit = babysitAction(next, blockers[0]?.reason ?? null, input.draft);
      expect(babysit as string | null).toBe(entry.expectedBabysit);
    }
  });

  test("pollDelay matches every fixture case", () => {
    for (const entry of fixture.pollDelay) {
      expect(pollDelay(entry.intervalMs, entry.poll)).toBe(entry.expected);
    }
  });
});

describe("nativePrStatus and nativeCiWait bridge helpers", () => {
  test("derive spawn timeout headroom and distinguish exit-4 needs_runtime from pending", () => {
    const seen: number[] = [];
    const okSpawn = (_cmd: string, _args: readonly string[], opts: { timeout: number }) => {
      seen.push(opts.timeout);
      return {
        status: 0,
        signal: null,
        stdout: JSON.stringify({ ok: true, code: "ok", data: { state: "ready" } }),
        stderr: "",
        error: undefined,
      };
    };
    nativePrStatus(["--pr", "42"], { binaryPath: "/fake/workit-native", spawn: okSpawn });
    nativeCiWait(["--pr", "42", "--timeout", "2m"], {
      binaryPath: "/fake/workit-native",
      spawn: okSpawn,
    });
    nativeCiWait(["--pr", "42"], { binaryPath: "/fake/workit-native", spawn: okSpawn });
    expect(seen).toEqual([45_000, 150_000, 1_230_000]);

    const runtimeRes = nativePrStatus(["--pr", "42"], {
      binaryPath: "/fake/workit-native",
      spawn: () => ({
        status: 4,
        signal: null,
        stdout: JSON.stringify({ needsRuntime: true, reason: "non_github_forge" }),
        stderr: "",
        error: undefined,
      }),
    });
    expect(runtimeRes.ok).toBe(false);
    if (!runtimeRes.ok) {
      expect(runtimeRes.code).toBe("needs_runtime");
      expect(runtimeRes.reason).toBe("non_github_forge");
    }

    const pendingRes = nativeCiWait(["--pr", "42", "--timeout", "1s"], {
      binaryPath: "/fake/workit-native",
      spawn: () => ({
        status: 4,
        signal: null,
        stdout: JSON.stringify({
          ok: false,
          code: "pending",
          data: { state: "in_progress", reason: "checks_pending" },
        }),
        stderr: "",
        error: undefined,
      }),
    });
    expect(pendingRes.ok).toBe(false);
    if (!pendingRes.ok) {
      expect(pendingRes.code).toBe("failed");
      expect(pendingRes.exitCode).toBe(4);
    }
  });

  test("preserves isBot, outdated, and missingRequired on NativePrStatusReport and NativeCiWaitReport", () => {
    const prRes = nativePrStatus(["--pr", "42"], {
      binaryPath: "/fake/workit-native",
      spawn: () => ({
        status: 0,
        signal: null,
        stdout: JSON.stringify({
          forge: "github",
          repo: "acme/demo",
          number: 42,
          title: "polish",
          url: "https://github.com/acme/demo/pull/42",
          state: "open",
          draft: false,
          base: "main",
          head: { branch: "feature/x", sha: "abc123", localSha: "abc123", pushed: true },
          mergeable: "yes",
          mergeState: "clean",
          conflicts: false,
          rebaseRequired: false,
          inMergeQueue: false,
          behindBase: null,
          checks: {
            state: "pending",
            failing: [],
            pending: [],
            passing: 1,
            missingRequired: ["lint"],
          },
          reviews: {
            decision: "approved",
            unresolvedThreads: [
              {
                id: "t1",
                path: "src/lib.rs",
                line: 10,
                author: "dependabot[bot]",
                isBot: true,
                outdated: true,
                body: "update",
                url: "https://github.com/acme/demo/pull/42#discussion_r1",
              },
            ],
          },
          blockers: ["unresolved_threads"],
          truncated: false,
          next: "RESOLVE_THREADS",
          babysit: "address-threads",
        }),
        stderr: "",
        error: undefined,
      }),
    });
    expect(prRes.ok).toBe(true);
    if (prRes.ok) {
      expect(prRes.data.checks.missingRequired).toEqual(["lint"]);
      expect(prRes.data.reviews.unresolvedThreads[0]?.isBot).toBe(true);
      expect(prRes.data.reviews.unresolvedThreads[0]?.outdated).toBe(true);
    }

    const branchWaitRes = nativeCiWait(["--branch", "main"], {
      binaryPath: "/fake/workit-native",
      spawn: () => ({
        status: 0,
        signal: null,
        stdout: JSON.stringify({
          ok: true,
          code: "ok",
          data: {
            state: "ready",
            reason: "passing",
            target: "branch",
            polls: 1,
            elapsedMs: 10,
            timeoutMs: 60_000,
            ref: {
              branch: "main",
              sha: "abc123",
              checks: [{ name: "CI / test", state: "passing", url: null }],
              missingRequired: ["lint"],
            },
          },
        }),
        stderr: "",
        error: undefined,
      }),
    });
    expect(branchWaitRes.ok).toBe(true);
    if (branchWaitRes.ok) {
      expect(branchWaitRes.data.data.ref?.missingRequired).toEqual(["lint"]);
    }

    const unknownRequiredRes = nativeCiWait(["--branch", "main"], {
      binaryPath: "/fake/workit-native",
      spawn: () => ({
        status: 0,
        signal: null,
        stdout: JSON.stringify({
          ok: true,
          code: "ok",
          data: {
            state: "ready",
            reason: "passing",
            target: "branch",
            polls: 1,
            elapsedMs: 10,
            timeoutMs: 60_000,
            ref: {
              branch: "main",
              sha: "abc123",
              checks: [{ name: "CI / test", state: "passing", url: null }],
              missingRequired: null,
            },
          },
        }),
        stderr: "",
        error: undefined,
      }),
    });
    expect(unknownRequiredRes.ok).toBe(true);
    if (unknownRequiredRes.ok) {
      expect(unknownRequiredRes.data.data.ref?.missingRequired).toBeNull();
    }
  });
});
