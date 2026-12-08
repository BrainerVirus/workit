import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tipCi, type CiSource } from "@/packages/workit-core/src/forge/ci-presence";
import {
  buildStatusDoc,
  headChecksState,
  prStatusReport,
  waitVerdict,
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
  connect,
  githubRoutes,
  gitlabMr,
  gitlabRoutes,
  statusOf,
  useForgeHarness,
} from "./shared";

// #1003: an empty check set on a PR head is never green where CI runs. On
// GitHub the forge decides, not the workflow files: within 120 s of the PR's
// last update the set is unknown (pending); after it, an Actions run for the
// head is CI still to register, and with none the base tip decides (only
// external statuses: wait; none: no CI; Actions checks: no run for this PR).

const { repoFor } = useForgeHarness();

const SETTLED = "2020-01-01T00:00:00Z";
const unprotected = { "GET repos/o/r/branches/main": JSON.stringify({ protected: false }) };
const runsKey = (repo: ForgeRepo): string =>
  `GET repos/o/r/actions/runs?head_sha=${repo.head}&per_page=100`;

/** The passing PR fixture with no check on the head, updated at `updatedAt` (absent when undefined). */
const emptyPr = (updatedAt?: string): string => {
  const doc = JSON.parse(fixture("github/pr-passing.json"));
  const pr = doc.data.repository.pullRequest;
  pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [];
  if (updatedAt !== undefined) pr.updatedAt = updatedAt;
  return JSON.stringify(doc);
};

const runsReply = (
  runs: Array<{ name?: string; status?: string; head_sha?: string }>,
  sha = "{{HEAD}}",
): string =>
  JSON.stringify({
    total_count: runs.length,
    workflow_runs: runs.map((run, index) => ({ id: 500 + index, head_sha: sha, ...run })),
  });

const actionsCheck = (name: string, index = 0) => ({
  __typename: "CheckRun",
  name,
  status: "COMPLETED",
  conclusion: "SUCCESS",
  detailsUrl: null,
  databaseId: 900 + index,
  checkSuite: { workflowRun: { databaseId: 9, workflow: { name: "CI" } } },
});
const statusContext = (context: string) => ({
  __typename: "StatusContext",
  context,
  state: "SUCCESS",
  targetUrl: null,
});

const baseChecks = (nodes: unknown[]): string =>
  JSON.stringify({
    data: {
      repository: {
        object: {
          oid: "base",
          statusCheckRollup: {
            contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
          },
        },
      },
    },
  });

/** A GitHub PR with no check on its head: `pr status` over `routes`, and the runs calls made. */
const emptyStatus = (repo: ForgeRepo, routes: Record<string, Reply>) => {
  const { resolved, calls } = connect(repo, {
    ...githubRoutes(),
    ...unprotected,
    [GH_STATUS]: emptyPr(SETTLED),
    ...routes,
  });
  const report = prStatusReport(repo.cwd, resolved, {});
  if (!report.ok) throw new Error(report.error);
  const runsCalls = calls.filter((call) => call.endpoint.includes("/actions/runs?head_sha="));
  return { doc: report.data.doc, runsCalls };
};

const throwing =
  (what: string): Reply =>
  () => {
    throw new Error(`${what} must not be read here`);
  };

describe("#1003 an empty check set is not green (GitHub: the forge decides)", () => {
  test("a) Given the PR was updated 20 s ago and its head has no check, When pr status, Then checks are pending (unknown), WAITING_CI, babysit waits, and the runs API is not asked", () => {
    const repo = repoFor("github");
    const { doc, runsCalls } = emptyStatus(repo, {
      [GH_STATUS]: emptyPr(new Date(Date.now() - 20_000).toISOString()),
      [runsKey(repo)]: throwing("the runs within the settle window"),
    });
    expect(doc.checks).toMatchObject({
      state: "pending",
      failing: [],
      pending: [],
      passing: 0,
      ciConfigured: null,
    });
    expect(doc.checks.ciReason).toMatch(
      /^the PR was updated \d+s ago; an empty set settles in \d+s$/u,
    );
    expect(doc.blockers).toContain("checks_not_registered");
    expect(doc.next).toBe("WAITING_CI");
    expect(doc.babysit).toBe("wait");
    expect(runsCalls).toHaveLength(0);
    // However long a wait has run, the empty set never turns green.
    expect(waitVerdict(doc, { elapsedMs: 6 * 3_600_000 })).toEqual({
      state: "waiting",
      reason: "checks_not_registered",
    });
  });

  test("b) Given a settled PR whose head has one queued Actions run, When pr status, Then checks are pending and CI runs, naming the run", () => {
    const repo = repoFor("github");
    const { doc } = emptyStatus(repo, {
      [runsKey(repo)]: runsReply([{ name: "CI", status: "queued" }]),
    });
    expect(doc.checks).toMatchObject({
      state: "pending",
      ciConfigured: true,
      ciReason: "1 Actions run on this head (CI: queued)",
    });
    expect(doc.next).toBe("WAITING_CI");
  });

  test("c) Given a settled PR, no Actions run on its head and only Actions checks on the base tip, When pr status, Then it reads none: Actions started no run on this PR", () => {
    const repo = repoFor("github");
    const { doc } = emptyStatus(repo, {
      [runsKey(repo)]: runsReply([]),
      "graphql branch-checks": baseChecks([actionsCheck("test"), actionsCheck("lint", 1)]),
    });
    expect(doc.checks).toMatchObject({
      state: "none",
      ciConfigured: false,
      ciReason:
        "GitHub Actions started no run on this head (its workflows' triggers or filters do not include this PR)",
    });
    expect(doc.blockers).not.toContain("checks_not_registered");
  });

  test("d) Given a settled PR, no Actions run and only status contexts on the base tip (external CI), When pr status, Then the empty head set is pending", () => {
    const repo = repoFor("github");
    const { doc } = emptyStatus(repo, {
      [runsKey(repo)]: runsReply([]),
      "graphql branch-checks": baseChecks([
        statusContext("ci/circleci: test"),
        statusContext("ci/circleci: lint"),
        statusContext("buildkite"),
        statusContext("jenkins"),
      ]),
    });
    expect(doc.checks).toMatchObject({
      state: "pending",
      ciConfigured: true,
      ciReason:
        "external CI reports on the main tip (ci/circleci: test, ci/circleci: lint, buildkite, …)",
    });
    expect(doc.next).toBe("WAITING_CI");
  });

  test("e) Given a settled PR, no Actions run and a base tip with both Actions and external checks, When pr status, Then it reads none", () => {
    const repo = repoFor("github");
    const { doc } = emptyStatus(repo, {
      [runsKey(repo)]: runsReply([]),
      "graphql branch-checks": baseChecks([actionsCheck("test"), statusContext("ci/circleci")]),
    });
    expect(doc.checks).toMatchObject({ state: "none", ciConfigured: false });
  });

  test("f) Given a settled PR, no Actions run and no check on the base tip, When pr status, Then it says no CI is configured, not passing, and the gate keeps its policy", () => {
    const repo = repoFor("github");
    const { doc } = emptyStatus(repo, { [runsKey(repo)]: runsReply([]) });
    expect(doc.checks).toMatchObject({ state: "none", ciConfigured: false });
    expect(doc.checks.ciReason).toStartWith("no CI configured");
    expect(doc.next).toBe("READY");
    expect(waitVerdict(doc, { elapsedMs: 0 }).reason).toBe("no_checks_yet");
    expect(waitVerdict(doc, { elapsedMs: 130_000 })).toEqual({
      state: "ready",
      reason: "no_ci",
    });
  });

  const unknowns: Array<[string, (repo: ForgeRepo) => Record<string, Reply>, string]> = [
    [
      "the runs API answers 500",
      (repo) => ({ [runsKey(repo)]: replyError("gh: HTTP 500 Internal Server Error") }),
      "CI presence unknown: the Actions runs for head",
    ],
    [
      "the runs API returns a body without workflow_runs",
      (repo) => ({ [runsKey(repo)]: JSON.stringify({ message: "?" }) }),
      "CI presence unknown: the Actions runs for head",
    ],
    [
      "the runs API returns a run for another commit",
      (repo) => ({
        [runsKey(repo)]: runsReply([{ name: "CI", status: "queued" }], "f".repeat(40)),
      }),
      "CI presence unknown: the Actions runs for head",
    ],
    [
      "the base checks cannot be read",
      (repo) => ({
        [runsKey(repo)]: runsReply([]),
        "graphql branch-checks": replyError("gh: HTTP 502"),
      }),
      "CI presence unknown: the main checks could not be read",
    ],
    [
      "the forge does not say when the PR was updated",
      (repo) => ({ [GH_STATUS]: emptyPr(), [runsKey(repo)]: throwing("the runs") }),
      "CI presence unknown: the forge did not say when the PR was last updated",
    ],
    [
      "updatedAt does not parse",
      (repo) => ({ [GH_STATUS]: emptyPr("yesterday"), [runsKey(repo)]: throwing("the runs") }),
      "CI presence unknown: the forge did not say when the PR was last updated",
    ],
  ];
  for (const [label, routes, why] of unknowns)
    test(`g) Given ${label}, When pr status, Then the unknown answer fails closed to pending`, () => {
      const repo = repoFor("github");
      const { doc } = emptyStatus(repo, routes(repo));
      expect(doc.checks).toMatchObject({ state: "pending", ciConfigured: null });
      expect(doc.checks.ciReason).toStartWith(why);
      expect(doc.next).toBe("WAITING_CI");
    });

  test("g) Given the runs API answers 404 (Actions never used), When pr status, Then that is zero runs and the base tip decides", () => {
    const repo = repoFor("github");
    const { doc } = emptyStatus(repo, {
      [runsKey(repo)]: replyError("gh: Not Found (HTTP 404)"),
    });
    expect(doc.checks).toMatchObject({ state: "none", ciConfigured: false });
    expect(doc.checks.ciReason).toStartWith("no CI configured");
  });

  test("h) Given two status reads of one head, zero runs and then one, When buildStatusDoc runs twice, Then the second read is pending (no answer is kept)", () => {
    const repo = repoFor("github");
    let reads = 0;
    const { resolved } = connect(repo, {
      ...githubRoutes(),
      ...unprotected,
      [GH_STATUS]: emptyPr(SETTLED),
      "graphql branch-checks": baseChecks([actionsCheck("test")]),
      [runsKey(repo)]: () =>
        reads++ === 0 ? runsReply([]) : runsReply([{ name: "CI", status: "in_progress" }]),
    });
    const status = resolved.forge.prStatus(12);
    if (!status.ok) throw new Error(status.error);
    const build = () => {
      const doc = buildStatusDoc(repo.cwd, resolved, status.data, { logLines: 0, behind: false });
      if (!doc.ok) throw new Error(doc.error);
      return doc.data.checks;
    };
    expect(build()).toMatchObject({ state: "none", ciConfigured: false });
    expect(build()).toMatchObject({ state: "pending", ciConfigured: true });
    expect(reads).toBe(2);
  });

  test("i) Given a head whose workflow has a non-ASCII filename and a paths filter, When pr status, Then only the runs API decides", () => {
    const repo = repoFor("github");
    mkdirSync(path.join(repo.cwd, ".github/workflows"), { recursive: true });
    writeFileSync(
      path.join(repo.cwd, ".github/workflows/prüfung-ç.yml"),
      "on:\n  pull_request:\n    paths: ['**/*.ts']\n",
    );
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "ci");
    const head = repo.git("rev-parse", "HEAD");
    repo.subs["{{HEAD}}"] = head;
    const key = `GET repos/o/r/actions/runs?head_sha=${head}&per_page=100`;
    const base = { "graphql branch-checks": baseChecks([actionsCheck("test")]) };
    expect(emptyStatus(repo, { ...base, [key]: runsReply([]) }).doc.checks.state).toBe("none");
    expect(
      emptyStatus(repo, { ...base, [key]: runsReply([{ name: "TS", status: "queued" }]) }).doc
        .checks,
    ).toMatchObject({ state: "pending", ciConfigured: true });
  });

  test("k) Given checks present and passing, When pr status, Then it stays ready and neither the runs nor the base are read", () => {
    const repo = repoFor("github");
    const doc = statusOf(repo, {
      ...githubRoutes(),
      ...unprotected,
      [GH_STATUS]: fixture("github/pr-passing.json"),
      [runsKey(repo)]: throwing("the runs"),
      "graphql branch-checks": throwing("the base checks"),
    });
    expect(doc.checks).toMatchObject({ state: "passing", ciConfigured: true });
    expect(doc.next).toBe("READY");
    expect(waitVerdict(doc, { elapsedMs: 0 })).toEqual({
      state: "ready",
      reason: "passing",
    });
  });

  test("k) Given a GitLab MR with no pipeline in a project with .gitlab-ci.yml, When pr status, Then checks are pending, not ready", () => {
    const repo = repoFor("gitlab");
    writeFileSync(path.join(repo.cwd, ".gitlab-ci.yml"), "test:\n  script: [true]\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "ci");
    repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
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
    expect(doc.checks).toMatchObject({
      state: "pending",
      passing: 0,
      ciConfigured: true,
      ciReason: ".gitlab-ci.yml defines a pipeline",
    });
    expect(doc.next).toBe("WAITING_CI");
  });
});

describe("headChecksState (the fanout board's CI column)", () => {
  const status = (head: string, updatedAt: string | null, checks: ForgePrStatus["checks"] = []) =>
    ({
      head: { branch: "feature/x", sha: head },
      base: "main",
      baseSha: null,
      checks,
      requiredContexts: [],
      updatedAt,
    }) as unknown as ForgePrStatus;
  const source = (runs: Reply, base = 0) => {
    const calls: string[] = [];
    return {
      calls,
      source: {
        forge: {
          kind: "github",
          apiHost: "github.com",
          repo: "o/r",
          branchChecks: () => ({
            ok: true,
            data: {
              sha: null,
              checks: Array.from({ length: base }, () => ({ runId: 1 })),
              requiredKnown: true,
            },
          }),
        },
        runner: (_bin: string, args: readonly string[]) => {
          calls.push(args.join(" "));
          const reply = typeof runs === "function" ? runs({} as never) : runs;
          return typeof reply === "string"
            ? { status: 0, stdout: reply, stderr: "", timedOut: false, missing: false }
            : reply;
        },
      } as unknown as CiSource,
    };
  };
  const head = "a".repeat(40);
  const now = Date.parse("2026-06-01T12:00:00Z");

  test("within the settle window it is pending and the forge is not asked; past it, the runs decide", () => {
    const { source: fresh, calls } = source(runsReply([], head));
    expect(headChecksState("/", fresh, status(head, "2026-06-01T11:59:30Z"), now)).toMatchObject({
      state: "pending",
      ci: { configured: null, why: "the PR was updated 30s ago; an empty set settles in 90s" },
    });
    expect(calls).toHaveLength(0);
    expect(headChecksState("/", fresh, status(head, "2026-06-01T11:58:00Z"), now)).toMatchObject({
      state: "none",
      ci: { configured: false },
    });
    expect(calls).toEqual([`api repos/o/r/actions/runs?head_sha=${head}&per_page=100`]);
  });

  test("a runner that throws is unknown, so pending", () => {
    const { source: broken } = source(() => {
      throw new Error("boom");
    });
    expect(headChecksState("/", broken, status(head, SETTLED), now).state).toBe("pending");
  });

  test("a head with checks is not read for presence", () => {
    const { source: never, calls } = source(throwing("the runs"));
    const passing = [{ state: "passing", required: null }] as unknown as ForgePrStatus["checks"];
    expect(headChecksState("/", never, status(head, SETTLED, passing), now)).toEqual({
      state: "passing",
      ci: null,
    });
    expect(calls).toHaveLength(0);
  });

  test("a head whose every gating check was skipped and where nothing passed is pending; a passed check on the head passes it (#1050)", () => {
    const { source: never, calls } = source(throwing("the runs"));
    const checks = (...states: string[]) =>
      states.map((state) => ({ state, required: null })) as unknown as ForgePrStatus["checks"];
    // A skipped required check (a path filter) beside a passed optional one: GitHub counts it satisfied.
    const filtered = [
      { state: "skipped", required: true },
      { state: "passing", required: false },
    ] as unknown as ForgePrStatus["checks"];
    expect(headChecksState("/", never, status(head, SETTLED, filtered), now).state).toBe("passing");
    const nothingPassed = [
      { state: "skipped", required: true },
      { state: "skipped", required: false },
    ] as unknown as ForgePrStatus["checks"];
    expect(headChecksState("/", never, status(head, SETTLED, nothingPassed), now).state).toBe(
      "pending",
    );
    expect(
      headChecksState("/", never, status(head, SETTLED, checks("skipped", "skipped")), now),
    ).toEqual({ state: "pending", ci: null });
    expect(
      headChecksState("/", never, status(head, SETTLED, checks("skipped", "passing")), now).state,
    ).toBe("passing");
    expect(
      headChecksState("/", never, status(head, SETTLED, checks("skipped", "failing")), now).state,
    ).toBe("failing");
    expect(calls).toHaveLength(0);
  });
});

describe("tipCi (ci wait --branch)", () => {
  test("GitHub: a run on the tip is CI, none is no CI, an unreadable list is unknown; no git read", () => {
    const tip = "b".repeat(40);
    const github = (reply: string | ReturnType<typeof replyError>): CiSource =>
      ({
        forge: { kind: "github", apiHost: "github.com", repo: "o/r", branchChecks: () => null },
        runner: () =>
          typeof reply === "string"
            ? { status: 0, stdout: reply, stderr: "", timedOut: false, missing: false }
            : reply,
      }) as unknown as CiSource;
    // A cwd that is not a repository: GitHub never reads git here.
    expect(tipCi("/", github(runsReply([{ name: "CI", status: "queued" }], tip)), tip)).toEqual({
      configured: true,
      why: `1 Actions run on ${tip.slice(0, 12)} (CI: queued)`,
    });
    expect(tipCi("/", github(runsReply([], tip)), tip).configured).toBe(false);
    expect(tipCi("/", github(replyError("gh: HTTP 500")), tip).configured).toBeNull();
  });

  test("GitLab: .gitlab-ci.yml at the tip is CI, none is no CI, an unknown commit is unknown", () => {
    const repo = repoFor("gitlab");
    const gitlab = { forge: { kind: "gitlab" } } as unknown as CiSource;
    expect(tipCi(repo.cwd, gitlab, repo.head).configured).toBe(false);
    writeFileSync(path.join(repo.cwd, ".gitlab-ci.yml"), "test:\n  script: [true]\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "ci");
    expect(tipCi(repo.cwd, gitlab, repo.git("rev-parse", "HEAD")).configured).toBe(true);
    expect(tipCi(repo.cwd, gitlab, "f".repeat(40), ["origin"]).configured).toBeNull();
  });
});
