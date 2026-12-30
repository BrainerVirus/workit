import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  replyError,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1003: two PRs merged on `checks none: 0 failing, 0 pending, 0 passing`
// right after a push. On GitHub the forge decides whether an empty set is
// CI still to register: within 120 s of the PR's last update it waits; then
// an Actions run for the head waits to the bound, and with none the base tip
// decides (external statuses wait; no check or Actions checks read none).

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-ci-wait-empty-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const repo of repos.splice(0)) repo.cleanup();
});

const STATUS = 'graphql status {"owner":"o","name":"r","number":"12"}';
const RUNS = "GET repos/o/r/actions/runs?head_sha={{HEAD}}&per_page=100";
// The fake clock ci wait runs on; a PR updated at SETTLED is past the settle window.
const START = Date.parse("2026-06-01T12:00:00Z");
const SETTLED = "2020-01-01T00:00:00Z";

/** The passing PR fixture with no check on the head, updated at `updatedAt` (absent when null). */
const emptyPr = (updatedAt: string | null = SETTLED): string => {
  const doc = JSON.parse(fixture("github/pr-passing.json"));
  const pr = doc.data.repository.pullRequest;
  pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [];
  if (updatedAt !== null) pr.updatedAt = updatedAt;
  return JSON.stringify(doc);
};

const runsReply = (runs: Array<{ name: string; status: string }>): string =>
  JSON.stringify({
    total_count: runs.length,
    workflow_runs: runs.map((run, index) => ({ id: 500 + index, head_sha: "{{HEAD}}", ...run })),
  });

const rollup = (oid: string, nodes: unknown[]): string =>
  JSON.stringify({
    data: {
      repository: {
        object: {
          oid,
          statusCheckRollup: {
            contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
          },
        },
      },
    },
  });

const passingRun = {
  __typename: "CheckRun",
  name: "test",
  status: "COMPLETED",
  conclusion: "SUCCESS",
  detailsUrl: "https://github.com/o/r/actions/runs/777",
  databaseId: 1,
  checkSuite: { workflowRun: { databaseId: 777, workflow: { name: "CI" } } },
};
const statusContext = { __typename: "StatusContext", context: "ci/circleci", state: "SUCCESS" };

/** A GitHub PR on an unprotected base: `status` per poll, the head's runs, and the base tip's checks. */
const setup = (status: Reply, options: { runs?: Reply; base?: unknown[] } = {}) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  let runsCalls = 0;
  const runs = options.runs ?? runsReply([]);
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/main": JSON.stringify({ name: "main", protected: false }),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "graphql find": fixture("github/find-pr.json"),
      [STATUS]: status,
      [RUNS.replace("{{HEAD}}", repo.head)]: (call) => {
        runsCalls += 1;
        return typeof runs === "function" ? runs(call) : runs;
      },
      "graphql branch-checks": rollup("base", options.base ?? []),
    },
    repo.subs,
  );
  let clock = START;
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return { repo, runsCalls: () => runsCalls };
};

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  const json = () => JSON.parse(stdout);
  const text = () => {
    const envelope = json();
    return envelope.message ?? envelope.error ?? JSON.stringify(envelope);
  };
  return { code, stdout, stderr, json, text };
};

test("a) Given a PR updated 20 s ago with no check on its head, When pr status, Then it is WAITING_CI with babysit wait, and the runs API is not asked", async () => {
  const { repo, runsCalls } = setup(emptyPr(new Date(Date.now() - 20_000).toISOString()));
  const json = await run(["pr", "status", "--json"], repo.cwd);
  expect(json.json().data).toMatchObject({
    checks: { state: "pending", ciConfigured: null },
    blockers: ["checks_not_registered"],
    next: "WAITING_CI",
    babysit: "wait",
  });
  const human = await run(["pr", "status"], repo.cwd);
  expect(human.stdout).toContain(
    "checks pending: 0 failing, 0 pending, 0 passing (checks_not_registered: none on this head yet; the PR was updated",
  );
  expect(human.stdout).not.toContain("next: READY");
  expect(runsCalls()).toBe(0);
});

test("a) Given a PR just updated whose workflows start no run, When ci wait, Then it waits out the settle window before it reads none", async () => {
  const { repo, runsCalls } = setup(emptyPr(new Date(START - 20_000).toISOString()), {
    base: [passingRun],
  });
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", reason: "no_ci" });
  expect(result.json().data.elapsedMs).toBeGreaterThanOrEqual(120_000);
  expect(runsCalls()).toBeGreaterThan(0);
});

test("b) Given a settled PR whose head has one queued Actions run and no check, When ci wait, Then it waits to its bound and exits 4 naming the run", async () => {
  const { repo } = setup(emptyPr(), { runs: runsReply([{ name: "CI", status: "queued" }]) });
  const result = await run(["ci", "wait", "--timeout", "20m", "--json"], repo.cwd);
  expect(result.code).toBe(4);
  const data = result.json().data;
  expect(data).toMatchObject({ state: "in_progress", reason: "checks_not_registered" });
  expect(data.elapsedMs).toBeGreaterThanOrEqual(20 * 60_000);
  expect(data.status.checks).toMatchObject({
    state: "pending",
    failing: [],
    pending: [],
    passing: 0,
    ciConfigured: true,
  });
  expect(result.text()).toContain(
    "the check set is empty (0 failing, 0 pending, 0 passing) and 1 Actions run on this head (CI: queued), so the empty set is not a pass",
  );
});

test("c) Given a settled PR, no Actions run on its head and only Actions checks on the base, When ci wait and pr status, Then it is none after the grace and says why", async () => {
  const { repo } = setup(emptyPr(), { base: [passingRun] });
  const wait = await run(["ci", "wait", "--json"], repo.cwd);
  expect(wait.code, wait.stdout).toBe(0);
  expect(wait.json().data).toMatchObject({ state: "ready", reason: "no_ci" });
  expect(wait.json().data.status.checks).toMatchObject({ state: "none", ciConfigured: false });
  const human = await run(["pr", "status"], repo.cwd);
  expect(human.stdout).toContain(
    "checks none: 0 failing, 0 pending, 0 passing (GitHub Actions started no run on this head (its workflows' triggers or filters do not include this PR))",
  );
});

test("d) Given a settled PR, no Actions run and only an external status on the base, When ci wait, Then it waits to its bound naming the external CI", async () => {
  const { repo } = setup(emptyPr(), { base: [statusContext] });
  const result = await run(["ci", "wait", "--timeout", "10m", "--json"], repo.cwd);
  expect(result.code).toBe(4);
  expect(result.json().data).toMatchObject({ reason: "checks_not_registered" });
  expect(result.text()).toContain("external CI reports on the main tip (ci/circleci)");
});

test("f) Given a repository with no CI at all, When ci wait and pr status, Then it says no CI is configured after the grace, unchanged", async () => {
  const { repo } = setup(emptyPr());
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", reason: "no_ci" });
  expect(result.json().data.status.checks).toMatchObject({ state: "none", ciConfigured: false });
  const human = await run(["pr", "status"], repo.cwd);
  expect(human.stdout).toContain(
    "checks none: 0 failing, 0 pending, 0 passing (no CI configured: GitHub Actions started no run",
  );
});

test("g) Given the runs API fails, When ci wait, Then the unknown answer waits to its bound and says so", async () => {
  const { repo } = setup(emptyPr(), { runs: replyError("gh: HTTP 500 Internal Server Error") });
  const result = await run(["ci", "wait", "--timeout", "10m", "--json"], repo.cwd);
  expect(result.code).toBe(4);
  expect(result.json().data.status.checks).toMatchObject({ state: "pending", ciConfigured: null });
  expect(result.text()).toContain("CI presence unknown: the Actions runs for head");
});

test("g) Given the forge does not say when the PR was updated, When pr status, Then the empty set is pending", async () => {
  const { repo, runsCalls } = setup(emptyPr(null));
  const json = await run(["pr", "status", "--json"], repo.cwd);
  expect(json.json().data.checks).toMatchObject({ state: "pending", ciConfigured: null });
  expect(json.json().data.next).toBe("WAITING_CI");
  expect(runsCalls()).toBe(0);
});

test("k) Given an Actions run on the head and checks that register late, When ci wait, Then it waits for them and passes on them", async () => {
  let polls = 0;
  const { repo } = setup(
    () => {
      polls += 1;
      return polls <= 6 ? emptyPr() : fixture("github/pr-passing.json");
    },
    { runs: () => runsReply([{ name: "CI", status: polls <= 6 ? "in_progress" : "completed" }]) },
  );
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", reason: "passing", polls: 7 });
});

test("k) Given checks present and passing, When ci wait and pr status, Then both are ready, and only the wait asks the runs, once, whether a new one is going (#1525)", async () => {
  const { repo, runsCalls } = setup(fixture("github/pr-passing.json"));
  const wait = await run(["ci", "wait", "--json"], repo.cwd);
  expect(wait.code).toBe(0);
  expect(wait.json().data).toMatchObject({ state: "ready", reason: "passing", polls: 1 });
  const status = await run(["pr", "status", "--json"], repo.cwd);
  expect(status.json().data).toMatchObject({ checks: { state: "passing" }, next: "READY" });
  expect(runsCalls()).toBe(1);
});

// j) ci wait --branch <b> with no PR: the branch's push runs (#912).

/** Branch `ci` (no PR): each poll's checks in turn, and the tip's Actions runs. */
const setupBranch = (polls: unknown[][], runs: Reply) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  repo.git("switch", "-q", "-c", "ci");
  const tip = repo.git("rev-parse", "HEAD");
  let poll = 0;
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/ci": JSON.stringify({ name: "ci", protected: false }),
      "GET repos/o/r/rules/branches/ci": "[]",
      "graphql find": JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }),
      "graphql branch-checks": () => rollup(tip, polls[Math.min(poll++, polls.length - 1)] ?? []),
      [`GET repos/o/r/actions/runs?head_sha=${tip}&per_page=100`]: runs,
    },
    { ...repo.subs, "{{HEAD}}": tip },
  );
  let clock = START;
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return { repo, tip };
};

test("j) Given an Actions run on the branch tip and no check past the grace, When ci wait --branch, Then it waits to its bound and exits 4 naming the run", async () => {
  const { repo, tip } = setupBranch([[]], runsReply([{ name: "CI", status: "queued" }]));
  const result = await run(
    ["ci", "wait", "--branch", "ci", "--timeout", "20m", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout + result.stderr).toBe(4);
  expect(result.json().data).toMatchObject({
    state: "in_progress",
    reason: "checks_not_registered",
    target: "branch",
    checks: [],
  });
  expect(result.json().data.elapsedMs).toBeGreaterThanOrEqual(20 * 60_000);
  expect(result.text()).toContain(
    `the check set is empty (0 failing, 0 pending, 0 passing), and 1 Actions run on ${tip.slice(0, 12)} (CI: queued), so the empty set is not a pass`,
  );
});

test("j) Given an Actions run on the tip and checks that register late, When ci wait --branch, Then it passes on them", async () => {
  let reads = 0;
  // Read once per poll past the grace: the run ends as its check registers.
  const { repo } = setupBranch([[], [], [], [], [], [passingRun]], () =>
    runsReply([{ name: "CI", status: (reads += 1) < 3 ? "queued" : "completed" }]),
  );
  const result = await run(["ci", "wait", "--branch", "ci", "--json"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", target: "branch", polls: 6 });
});

test("j) Given no Actions run on the branch tip, When ci wait --branch sees no check, Then it ends CI none after the grace", async () => {
  const { repo } = setupBranch([[]], runsReply([]));
  const result = await run(["ci", "wait", "--branch", "ci"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("CI none: no checks reported on ci");
  const json = await run(["ci", "wait", "--branch", "ci", "--json"], repo.cwd);
  expect(json.json().data).toMatchObject({ state: "ready", reason: "no_ci", checks: [] });
  expect(json.json().data.elapsedMs).toBeGreaterThanOrEqual(120_000);
});

test("j) Given the tip's Actions runs cannot be read, When ci wait --branch sees no check, Then it waits to its bound and says CI is unknown, not that it runs", async () => {
  const { repo, tip } = setupBranch([[]], replyError("gh: HTTP 500"));
  const result = await run(
    ["ci", "wait", "--branch", "ci", "--timeout", "10m", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout + result.stderr).toBe(4);
  expect(result.json().data).toMatchObject({ reason: "checks_not_registered" });
  expect(result.text()).toContain(
    `whether CI runs on ${tip.slice(0, 12)} is unknown (its Actions runs could not be read)`,
  );
});

// #1050: two holes read an unsettled branch as green.
test("j) Given no check on the branch tip and a timeout inside the grace, When ci wait --branch ends, Then it exits 4 not ready (the grace never ends green)", async () => {
  const { repo } = setupBranch([[]], runsReply([]));
  const result = await run(
    ["ci", "wait", "--branch", "ci", "--timeout", "30s", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout + result.stderr).toBe(4);
  expect(result.json().data).toMatchObject({ state: "in_progress", reason: "no_checks_yet" });
});

test("j) Given only skipped checks on the branch tip, When ci wait --branch runs, Then it waits to its bound and exits 4, never ready", async () => {
  const skipped = { ...passingRun, conclusion: "SKIPPED" };
  const { repo } = setupBranch([[skipped]], runsReply([]));
  const result = await run(
    ["ci", "wait", "--branch", "ci", "--timeout", "10m", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout + result.stderr).toBe(4);
  expect(result.json().data).toMatchObject({
    state: "in_progress",
    reason: "checks_not_registered",
    checks: [{ state: "skipped" }],
  });
  expect(result.text()).toContain("every check on ci");
});
