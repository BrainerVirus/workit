import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ciConfigured, pushCiAt } from "@/packages/workit-core/src/forge/ci-presence";
import { headChecksState, waitVerdict } from "@/packages/workit-core/src/forge/report";
import type { ForgePrStatus } from "@/packages/workit-core/src/forge/types";
import {
  fixture,
  replyError,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";
import {
  GH_STATUS,
  GL,
  GL_PIPE,
  githubRoutes,
  gitlabMr,
  gitlabRoutes,
  statusOf,
  useForgeHarness,
} from "./shared";

// #1003: an empty check set on a PR head is never green where CI runs. Only a
// repository with no CI at all reads "none"; anything else waits.

const { repoFor } = useForgeHarness();

const unprotected = { "GET repos/o/r/branches/main": JSON.stringify({ protected: false }) };

const emptyRollup = (): string => {
  const doc = JSON.parse(fixture("github/pr-passing.json"));
  doc.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [];
  return JSON.stringify(doc);
};

const baseChecks = (names: string[]): string =>
  JSON.stringify({
    data: {
      repository: {
        object: {
          oid: "base",
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: names.map((name, index) => ({
                __typename: "CheckRun",
                name,
                status: "COMPLETED",
                conclusion: "SUCCESS",
                detailsUrl: null,
                databaseId: 900 + index,
                checkSuite: { workflowRun: { databaseId: 9, workflow: { name: "CI" } } },
              })),
            },
          },
        },
      },
    },
  });

/** Commit `file` on the PR branch and make it the head the forge reports. */
const commitOnHead = (repo: ForgeRepo, file: string): void => {
  mkdirSync(path.dirname(path.join(repo.cwd, file)), { recursive: true });
  writeFileSync(path.join(repo.cwd, file), "on: [push]\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "ci");
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
};

describe("#1003 an empty check set is not green", () => {
  test("Given a PR head with 0 failing, 0 pending, 0 passing checks in a repo with workflows, When pr status, Then checks are pending, not ready, and babysit waits", () => {
    const repo = repoFor("github");
    commitOnHead(repo, ".github/workflows/ci.yml");
    const doc = statusOf(repo, { ...githubRoutes(), ...unprotected, [GH_STATUS]: emptyRollup() });
    expect(doc.checks).toMatchObject({
      state: "pending",
      failing: [],
      pending: [],
      passing: 0,
      ciConfigured: true,
    });
    expect(doc.blockers).toContain("checks_not_registered");
    expect(doc.next).toBe("WAITING_CI");
    expect(doc.babysit).toBe("wait");
    // However long the wait has run, the empty set never turns green.
    expect(waitVerdict(doc, { elapsedMs: 6 * 3_600_000 })).toEqual({
      state: "waiting",
      reason: "checks_not_registered",
    });
  });

  test("Given no workflow files but the base branch carries checks (external CI), When pr status, Then the empty head set is pending", () => {
    const repo = repoFor("github");
    const doc = statusOf(repo, {
      ...githubRoutes(),
      ...unprotected,
      [GH_STATUS]: emptyRollup(),
      "graphql branch-checks": baseChecks(["ci/circleci: test"]),
    });
    expect(doc.checks.state).toBe("pending");
    expect(doc.checks.ciConfigured).toBe(true);
    expect(doc.next).toBe("WAITING_CI");
  });

  test("Given a repository with no CI at all, When pr status, Then it reads no CI configured (none), not passing, and the gate keeps its existing policy", () => {
    const repo = repoFor("github");
    const doc = statusOf(repo, { ...githubRoutes(), ...unprotected, [GH_STATUS]: emptyRollup() });
    expect(doc.checks).toMatchObject({ state: "none", ciConfigured: false });
    expect(doc.checks.state).not.toBe("passing");
    expect(doc.blockers).not.toContain("checks_not_registered");
    expect(doc.next).toBe("READY");
    expect(waitVerdict(doc, { elapsedMs: 0 }).reason).toBe("no_checks_yet");
    expect(waitVerdict(doc, { elapsedMs: 130_000 })).toEqual({
      state: "ready",
      reason: "no_checks",
    });
  });

  test("Given the base checks cannot be read and the trees show no CI, When pr status, Then the unknown answer fails closed to pending", () => {
    const repo = repoFor("github");
    const doc = statusOf(repo, {
      ...githubRoutes(),
      ...unprotected,
      [GH_STATUS]: emptyRollup(),
      "graphql branch-checks": replyError("gh: HTTP 502"),
    });
    expect(doc.checks).toMatchObject({ state: "pending", ciConfigured: null });
    expect(doc.next).toBe("WAITING_CI");
  });

  test("Given checks present and passing, When pr status, Then it stays ready and the presence read is skipped", () => {
    const repo = repoFor("github");
    const routes: Record<string, Reply> = {
      ...githubRoutes(),
      ...unprotected,
      [GH_STATUS]: fixture("github/pr-passing.json"),
      "graphql branch-checks": () => {
        throw new Error("a head with checks must not read the base for CI presence");
      },
    };
    const doc = statusOf(repo, routes);
    expect(doc.checks).toMatchObject({ state: "passing", ciConfigured: true });
    expect(doc.next).toBe("READY");
    expect(waitVerdict(doc, { elapsedMs: 0 })).toEqual({
      state: "ready",
      reason: "checks_passing",
    });
  });

  test("Given a GitLab MR with no pipeline in a project with .gitlab-ci.yml, When pr status, Then checks are pending, not ready", () => {
    const repo = repoFor("gitlab");
    commitOnHead(repo, ".gitlab-ci.yml");
    const mr = JSON.parse(gitlabMr());
    const routes = gitlabRoutes(
      JSON.stringify({
        ...mr,
        sha: repo.subs["{{HEAD}}"],
        head_pipeline: null,
        detailed_merge_status: "mergeable",
      }),
    );
    routes[`GET ${GL}/merge_requests/12/discussions?per_page=100&page=1`] = "[]";
    delete routes[`GET ${GL_PIPE}/jobs?per_page=100&page=1`];
    const doc = statusOf(repo, routes);
    expect(doc.checks).toMatchObject({ state: "pending", passing: 0, ciConfigured: true });
    expect(doc.next).toBe("WAITING_CI");
  });
});

describe("ciConfigured", () => {
  const forge = (read: () => unknown) =>
    ({ kind: "github", branchChecks: read }) as unknown as Parameters<typeof ciConfigured>[1];

  test("workflow files in the head tree answer without a forge call", () => {
    const repo = repoFor("github");
    commitOnHead(repo, ".github/workflows/ci.yaml");
    const head = repo.subs["{{HEAD}}"];
    expect(
      ciConfigured(
        repo.cwd,
        forge(() => {
          throw new Error("not called");
        }),
        { head, baseSha: null, base: "main" },
      ),
    ).toBe(true);
  });

  test("a non-workflow file under .github/workflows is not CI", () => {
    const repo = repoFor("github");
    commitOnHead(repo, ".github/workflows/README.md");
    const head = repo.subs["{{HEAD}}"];
    const empty = () => ({ ok: true, data: { sha: null, checks: [], requiredKnown: true } });
    expect(ciConfigured(repo.cwd, forge(empty), { head, baseSha: null, base: "main" })).toBe(false);
  });

  test("an unreadable tree and an empty base is unknown, not 'no CI'", () => {
    const repo = repoFor("github");
    const empty = () => ({ ok: true, data: { sha: null, checks: [], requiredKnown: true } });
    expect(
      ciConfigured(repo.cwd, forge(empty), {
        head: "0123456789abcdef0123456789abcdef01234567",
        baseSha: null,
        base: "main",
      }),
    ).toBeNull();
  });
});

describe("headChecksState (the fanout board's CI column)", () => {
  const status = (head: string, checks: ForgePrStatus["checks"] = []) =>
    ({
      head: { branch: "feature/x", sha: head },
      base: "main",
      baseSha: null,
      checks,
      requiredContexts: [],
    }) as unknown as ForgePrStatus;
  const forge = (checks: number) =>
    ({
      kind: "github",
      branchChecks: () => ({
        ok: true,
        data: {
          sha: null,
          checks: Array.from({ length: checks }, () => ({})),
          requiredKnown: true,
        },
      }),
    }) as unknown as Parameters<typeof headChecksState>[1];

  test("an empty set where CI runs is pending; with no CI at all it is none", () => {
    const repo = repoFor("github");
    commitOnHead(repo, ".github/workflows/ci.yml");
    expect(headChecksState(repo.cwd, forge(0), status(repo.subs["{{HEAD}}"]))).toEqual({
      state: "pending",
      ciConfigured: true,
    });
    const bare = repoFor("github");
    expect(headChecksState(bare.cwd, forge(0), status(bare.head))).toEqual({
      state: "none",
      ciConfigured: false,
    });
    expect(headChecksState(bare.cwd, forge(2), status(bare.head)).state).toBe("pending");
  });

  test("a known answer skips the presence read", () => {
    const repo = repoFor("github");
    const never = {
      kind: "github",
      branchChecks: () => {
        throw new Error("not called");
      },
    } as unknown as Parameters<typeof headChecksState>[1];
    expect(headChecksState(repo.cwd, never, status(repo.head), false).state).toBe("none");
  });
});

describe("pushCiAt (ci wait --branch)", () => {
  const cases: Array<[string, string, boolean]> = [
    ["on: push\n", "on: push", true],
    ["on: [push, pull_request]\n", "flow list", true],
    ["on:\n  push:\n    branches: [main]\n", "mapping", true],
    ["on:\n  - pull_request\n  - push\n", "sequence", true],
    ["on:\n  pull_request:\n    branches: [main]\n", "pull_request only", false],
  ];
  for (const [text, label, expected] of cases)
    test(`a workflow with ${label} ${expected ? "runs" : "does not run"} on push`, () => {
      const repo = repoFor("github");
      mkdirSync(path.join(repo.cwd, ".github/workflows"), { recursive: true });
      writeFileSync(path.join(repo.cwd, ".github/workflows/ci.yml"), text);
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", "ci");
      expect(pushCiAt(repo.cwd, "github", repo.git("rev-parse", "HEAD"))).toBe(expected);
    });

  test("no workflow is false; an unknown commit is null", () => {
    const repo = repoFor("github");
    expect(pushCiAt(repo.cwd, "github", repo.head)).toBe(false);
    expect(pushCiAt(repo.cwd, "github", "f".repeat(40))).toBeNull();
  });
});
