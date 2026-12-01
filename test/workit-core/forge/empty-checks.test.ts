import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ciPresence, pushCiAt } from "@/packages/workit-core/src/forge/ci-presence";
import {
  headChecksState,
  waitVerdict,
  type CiCache,
} from "@/packages/workit-core/src/forge/report";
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
const commitOnHead = (repo: ForgeRepo, file: string, text = "on: [push]\n"): string => {
  mkdirSync(path.dirname(path.join(repo.cwd, file)), { recursive: true });
  writeFileSync(path.join(repo.cwd, file), text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "ci");
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
  return repo.subs["{{HEAD}}"];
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

describe("ciPresence (PR mode)", () => {
  type Source = Parameters<typeof ciPresence>[1];
  const forge = (checks: number | "throw"): Source =>
    ({
      kind: "github",
      branchChecks: () => {
        if (checks === "throw") throw new Error("the base checks must not be read here");
        return {
          ok: true,
          data: {
            sha: null,
            checks: Array.from({ length: checks }, () => ({})),
            requiredKnown: true,
          },
        };
      },
    }) as unknown as Source;
  const refs = (repo: ForgeRepo, head: string, baseSha: string | null = repo.base) => ({
    head,
    headBranch: "feature/x",
    baseSha,
    base: "main",
  });
  const missing = "2".repeat(40);

  test("a workflow in the head tree that runs on the PR answers without a forge call", () => {
    const repo = repoFor("github");
    const head = commitOnHead(repo, ".github/workflows/ci.yaml", "on: pull_request\n");
    expect(ciPresence(repo.cwd, forge("throw"), refs(repo, head))).toEqual({
      configured: true,
      why: ".github/workflows/ci.yaml runs on this PR",
    });
  });

  test("a non-workflow file under .github/workflows is not CI", () => {
    const repo = repoFor("github");
    const head = commitOnHead(repo, ".github/workflows/README.md");
    expect(ciPresence(repo.cwd, forge(0), refs(repo, head))).toEqual({
      configured: false,
      why: "no CI configured",
    });
  });

  test("the head not readable here (base read, no CI there) is unknown, never 'no CI'", () => {
    const repo = repoFor("github");
    expect(ciPresence(repo.cwd, forge(0), refs(repo, missing)).configured).toBeNull();
  });

  test("the base tip not readable here (head read, no CI there) is unknown, never 'no CI'", () => {
    const repo = repoFor("github");
    const got = ciPresence(repo.cwd, forge(0), refs(repo, repo.head, missing));
    expect(got).toEqual({
      configured: null,
      why: `CI presence unknown: base tip ${missing.slice(0, 12)} is not readable here`,
    });
    expect(ciPresence(repo.cwd, forge(0), refs(repo, repo.head, null)).configured).toBeNull();
  });

  test("a PR that deletes the workflows still counts the base's: it waits", () => {
    const repo = repoFor("github");
    const base = commitOnHead(repo, ".github/workflows/ci.yml", "on: pull_request\n");
    repo.git("rm", "-q", "-r", ".github");
    repo.git("commit", "-q", "-m", "drop ci");
    const head = repo.git("rev-parse", "HEAD");
    expect(ciPresence(repo.cwd, forge("throw"), refs(repo, head, base)).configured).toBe(true);
  });

  test("a PR that deletes the workflows with the base tip not readable is unknown", () => {
    const repo = repoFor("github");
    commitOnHead(repo, ".github/workflows/ci.yml", "on: pull_request\n");
    repo.git("rm", "-q", "-r", ".github");
    repo.git("commit", "-q", "-m", "drop ci");
    const head = repo.git("rev-parse", "HEAD");
    expect(ciPresence(repo.cwd, forge(0), refs(repo, head, missing)).configured).toBeNull();
  });

  test("a head missing here is fetched by id from the remotes before deciding", () => {
    const repo = repoFor("github");
    // Another clone pushes a head that adds a workflow; this checkout lacks it.
    const other = path.join(repo.root, "other");
    const remote = path.join(repo.root, "remote.git");
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    run(repo.root, "clone", "-q", "-b", "feature/x", remote, other);
    mkdirSync(path.join(other, ".github/workflows"), { recursive: true });
    writeFileSync(path.join(other, ".github/workflows/ci.yml"), "on: pull_request\n");
    run(other, "add", "-A");
    run(
      other,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "-m",
      "ci",
    );
    run(other, "push", "-q", "origin", "HEAD:refs/heads/feature/x");
    const head = run(other, "rev-parse", "HEAD");
    expect(ciPresence(repo.cwd, forge(0), refs(repo, head)).configured).toBeNull();
    const fetched = ciPresence(repo.cwd, forge(0), {
      ...refs(repo, head),
      remotes: { head: "origin", base: "origin" },
    });
    expect(fetched).toEqual({ configured: true, why: ".github/workflows/ci.yml runs on this PR" });
  });

  // The PR (feature/x into main) changes only feature.txt (and the workflow).
  const cases: Array<[string, string, string | null]> = [
    ["on: pull_request\n", "pull_request", null],
    ["on:\n  pull_request_target:\n", "pull_request_target", null],
    ["on: push\n", "push to any branch", null],
    [
      "on:\n  pull_request:\n    paths: ['src/**']\n",
      "a paths filter the diff misses",
      "paths filter",
    ],
    ["on:\n  pull_request:\n    paths: ['*.txt']\n", "a paths filter the diff meets", null],
    [
      "on:\n  pull_request:\n    paths-ignore: ['**.txt', '.github/**']\n",
      "paths-ignore covering the diff",
      "paths filter",
    ],
    [
      "on:\n  pull_request:\n    branches: [release/**]\n",
      "a base branches filter",
      "branches filter",
    ],
    [
      "on:\n  pull_request:\n    branches-ignore: [main]\n",
      "branches-ignore on the base",
      "branches filter",
    ],
    ["on:\n  pull_request:\n    types: [closed]\n", "types: closed only", "types filter"],
    ["on:\n  push:\n    branches: [main]\n", "push to main only", "branches filter"],
    ["on:\n  push:\n    tags: ['v*']\n", "tag pushes only", "tag pushes only"],
    [
      "on:\n  schedule:\n    - cron: '0 0 * * *'\n  workflow_dispatch:\n",
      "schedule and dispatch only",
      "no pull_request or push trigger",
    ],
    [
      "on: [release, workflow_call]\n",
      "release and workflow_call",
      "no pull_request or push trigger",
    ],
  ];
  for (const [text, label, why] of cases)
    test(`a workflow on ${label} ${why ? "does not run" : "runs"} on the PR`, () => {
      const repo = repoFor("github");
      const head = commitOnHead(repo, ".github/workflows/ci.yml", text);
      // Checks on the base tip come from these workflows, not an external CI.
      const got = ciPresence(repo.cwd, forge(why ? 3 : "throw"), refs(repo, head));
      expect(got).toEqual(
        why
          ? { configured: false, why: `no workflow runs on this PR: ${why}` }
          : { configured: true, why: ".github/workflows/ci.yml runs on this PR" },
      );
    });

  test("the GitLab pipeline file in either tree counts", () => {
    const repo = repoFor("gitlab");
    const head = commitOnHead(repo, ".gitlab-ci.yml", "test:\n  script: [true]\n");
    const gitlab = { kind: "gitlab", branchChecks: () => ({ ok: false }) } as unknown as Source;
    expect(ciPresence(repo.cwd, gitlab, refs(repo, head)).configured).toBe(true);
  });
});

describe("headChecksState (the fanout board's CI column)", () => {
  const status = (head: string, base: string | null, checks: ForgePrStatus["checks"] = []) =>
    ({
      head: { branch: "feature/x", sha: head },
      base: "main",
      baseSha: base,
      checks,
      requiredContexts: [],
    }) as unknown as ForgePrStatus;
  const forge = (checks: number) =>
    ({
      forge: {
        kind: "github",
        branchChecks: () => ({
          ok: true,
          data: {
            sha: null,
            checks: Array.from({ length: checks }, () => ({})),
            requiredKnown: true,
          },
        }),
      },
    }) as unknown as Parameters<typeof headChecksState>[1];

  test("an empty set where CI runs is pending; with no CI at all it is none", () => {
    const repo = repoFor("github");
    commitOnHead(repo, ".github/workflows/ci.yml");
    expect(
      headChecksState(repo.cwd, forge(0), status(repo.subs["{{HEAD}}"], repo.base)).state,
    ).toBe("pending");
    const bare = repoFor("github");
    expect(headChecksState(bare.cwd, forge(0), status(bare.head, bare.base))).toMatchObject({
      state: "none",
      ci: { configured: false },
    });
    expect(headChecksState(bare.cwd, forge(2), status(bare.head, bare.base)).state).toBe("pending");
  });

  test("the cache is keyed by head: a push that adds the first workflow reads afresh and waits", () => {
    const repo = repoFor("github");
    const cache: CiCache = new Map();
    const first = headChecksState(repo.cwd, forge(0), status(repo.head, repo.base), cache);
    expect(first.state).toBe("none");
    const head = commitOnHead(repo, ".github/workflows/ci.yml", "on: pull_request\n");
    expect(headChecksState(repo.cwd, forge(0), status(head, repo.base), cache).state).toBe(
      "pending",
    );
    // The first head's answer is still served from the cache, without a forge read.
    const never = {
      forge: {
        kind: "github",
        branchChecks: () => {
          throw new Error("not called");
        },
      },
    } as unknown as Parameters<typeof headChecksState>[1];
    expect(headChecksState(repo.cwd, never, status(repo.head, repo.base), cache).state).toBe(
      "none",
    );
  });

  test("an unknown answer is never cached", () => {
    const repo = repoFor("github");
    const cache: CiCache = new Map();
    const missing = "3".repeat(40);
    expect(headChecksState(repo.cwd, forge(0), status(missing, repo.base), cache).state).toBe(
      "pending",
    );
    expect(cache.size).toBe(0);
  });
});

describe("pushCiAt (ci wait --branch)", () => {
  const cases: Array<[string, string, boolean]> = [
    ["on: push\n", "on: push", true],
    ["on: push # trigger\n", "a trailing comment", true],
    ['on: "push"\n', "a double-quoted scalar", true],
    ["on: ['push']\n", "a quoted flow list", true],
    ["on: [push, pull_request]\n", "flow list", true],
    ['"on":\n  "push":\n    branches: [main]\n', "quoted keys", false],
    ['"on":\n  "push":\n    branches: [ci]\n', "quoted keys naming the branch", true],
    ["on:\n  push:\n    branches: ['c*']\n", "a matching branch glob", true],
    ["on:\n  - pull_request\n  - push\n", "sequence", true],
    ["on:\n  pull_request:\n    branches: [main]\n", "pull_request only", false],
    ["on: workflow_dispatch\n", "dispatch only", false],
    ["on:\n  push:\n    tags: [v*]\n", "tags only", false],
    ["on:\n  push:\n    paths: [docs/**]\n", "a paths filter the tip misses", false],
    ["on:\n  push:\n    paths: ['.github/**']\n", "a paths filter the tip meets", true],
    ["on: *anchor\n", "an unreadable trigger", true],
  ];
  for (const [text, label, expected] of cases)
    test(`a workflow with ${label} ${expected ? "runs" : "does not run"} on a push to ci`, () => {
      const repo = repoFor("github");
      mkdirSync(path.join(repo.cwd, ".github/workflows"), { recursive: true });
      writeFileSync(path.join(repo.cwd, ".github/workflows/ci.yml"), text);
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", "ci");
      expect(pushCiAt(repo.cwd, "github", repo.git("rev-parse", "HEAD"), "ci")).toBe(expected);
    });

  test("no workflow is false; an unknown commit is null", () => {
    const repo = repoFor("github");
    expect(pushCiAt(repo.cwd, "github", repo.head, "ci")).toBe(false);
    expect(pushCiAt(repo.cwd, "github", "f".repeat(40), "ci", ["origin"])).toBeNull();
  });
});
