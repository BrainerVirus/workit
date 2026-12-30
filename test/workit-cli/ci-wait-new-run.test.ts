import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { recordReruns } from "@/packages/workit-core/src/forge/reruns";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1525: right after a push or a re-run the forge may still show the checks
// of the run before. A re-run keeps the head and the run id and raises the
// run's attempt, so `--head` alone cannot tell the two apart.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-ci-wait-new-run-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const repo of repos.splice(0)) repo.cleanup();
});

type RunState = {
  id?: number;
  status: string;
  conclusion?: string | null;
  run_attempt?: number;
  run_started_at?: string;
};
const PASSED = { status: "completed", conclusion: "success" };
const FAILED = { status: "completed", conclusion: "failure" };

/** What the forge shows at one poll: the checks, the head's runs, and the attempt of failed job 102. */
type Poll = {
  checks: "failing" | "passing" | "pending";
  runs: RunState[];
  jobAttempt?: number;
  head?: string;
};

const PR = {
  failing: "github/pr-failing-thread.json",
  passing: "github/pr-passing.json",
  pending: "github/pr-pending.json",
};

const checkRuns = (state: Poll["checks"]): unknown[] =>
  JSON.parse(fixture(PR[state])).data.repository.pullRequest.commits.nodes[0].commit
    .statusCheckRollup.contexts.nodes;

const START = Date.parse("2026-12-30T12:00:00Z");

/** PR 12, or with `branch` no PR but the push runs of feature/x; the last poll repeats. */
const setup = (script: (repo: ForgeRepo) => Poll[], branch = false) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  let polls: Poll[] = [];
  let count = 0;
  const now = () => polls[Math.min(Math.max(count - 1, 0), polls.length - 1)];
  const read = () => {
    count += 1;
    return now();
  };
  const runsOf: Reply = (call) =>
    JSON.stringify({
      workflow_runs: now().runs.map((entry) => ({
        id: 1,
        name: "CI",
        workflow_id: 7,
        head_sha: /head_sha=([0-9a-f]+)/u.exec(call.endpoint)?.[1],
        run_attempt: 1,
        run_started_at: "2026-12-30T11:00:00Z",
        conclusion: null,
        ...entry,
      })),
    });
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    "GET repos/o/r/branches/feature/x": JSON.stringify({ name: "feature/x", protected: false }),
    "GET repos/o/r/rules/branches/feature/x": "[]",
    "graphql find": branch
      ? JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } })
      : fixture("github/find-pr.json"),
    'graphql status {"owner":"o","name":"r","number":"12"}': () => {
      const poll = read();
      return fixture(PR[poll.checks]).replaceAll("{{HEAD}}", poll.head ?? repo.head);
    },
    "graphql branch-checks": (call) => {
      if (call.vars.ref !== "refs/heads/feature/x")
        return JSON.stringify({ data: { repository: { object: null } } });
      const poll = read();
      const contexts = {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: checkRuns(poll.checks),
      };
      return JSON.stringify({
        data: {
          repository: {
            object: { oid: poll.head ?? repo.head, statusCheckRollup: { contexts } },
          },
        },
      });
    },
    "GET repos/o/r/actions/jobs/102": () =>
      JSON.stringify({ id: 102, run_attempt: now().jobAttempt ?? 1 }),
    "GET repos/o/r/actions/jobs/102/logs": fixture("github/job-log.txt"),
  };
  polls = script(repo);
  for (const { head = repo.head } of polls)
    routes[`GET repos/o/r/actions/runs?head_sha=${head}&per_page=100`] = runsOf;
  const runner = replayRunner(routes, repo.subs);
  let clock = START;
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return { repo, elapsed: () => clock - START };
};

const wait = async (repo: ForgeRepo, ...argv: string[]) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd: repo.cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await main(["ci", "wait", ...argv, "--json"], io);
  return { code, stdout, json: JSON.parse(stdout) };
};

/** A commit on top of feature/x, as a push of this checkout leaves it. */
const push = (repo: ForgeRepo): string => {
  repo.git("commit", "-q", "--allow-empty", "-m", "more");
  const sha = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/feature/x", sha);
  return sha;
};

for (const branch of [false, true]) {
  const where = branch ? "a branch" : "a PR";
  const target = (repo: ForgeRepo) =>
    branch ? ["--branch", "feature/x", "--head", repo.head] : ["--head", repo.head];

  test(`Given ${where} whose failed run was re-run, When the checks still show the old failure, Then ci wait --head waits for the new attempt`, async () => {
    const { repo } = setup(
      () => [
        { checks: "failing", runs: [{ status: "queued", run_attempt: 2 }] },
        { checks: "pending", runs: [{ status: "in_progress", run_attempt: 2 }] },
        { checks: "passing", runs: [{ ...PASSED, run_attempt: 2 }] },
      ],
      branch,
    );
    const result = await wait(repo, ...target(repo));
    expect(result.code, result.stdout).toBe(0);
    expect(result.json.data).toMatchObject({ state: "ready", polls: 3 });
  });

  test(`Given ${where} whose green run was re-run, When the checks still show the old pass, Then ci wait waits and answers with the new failure`, async () => {
    const { repo } = setup(
      () => [
        { checks: "passing", runs: [{ status: "queued", run_attempt: 2 }] },
        { checks: "failing", runs: [{ ...FAILED, run_attempt: 2 }], jobAttempt: 2 },
      ],
      branch,
    );
    const result = await wait(repo, ...target(repo));
    expect(result.code, result.stdout).toBe(1);
    expect(result.json.data.polls).toBe(2);
  });

  test(`Given ${where} and a push of this checkout a moment ago, When the forge still shows the head before, Then ci wait without --head waits for the pushed one`, async () => {
    let next = "";
    const { repo } = setup((world) => {
      next = push(world);
      return [
        { checks: "failing", runs: [FAILED] },
        { checks: "passing", runs: [PASSED], head: next },
      ];
    }, branch);
    const result = await wait(repo, ...(branch ? ["--branch", "feature/x"] : []));
    expect(result.code, result.stdout).toBe(0);
    expect(result.json.data.polls).toBe(2);
    expect(result.stdout).toContain(next);
  });

  test(`Given ${where} whose new run never ends, When ci wait reaches its timeout, Then it exits 4 and names the run and its attempt`, async () => {
    const { repo } = setup(
      () => [{ checks: "failing", runs: [{ status: "queued", run_attempt: 2 }] }],
      branch,
    );
    const result = await wait(repo, ...target(repo), "--timeout", "5m");
    expect(result.code, result.stdout).toBe(4);
    expect(result.json.error).toContain("CI (run 1, attempt 2) is queued");
    expect(result.json.data.state).toBe("in_progress");
  });
}

test("Given a push whose quick workflow passed, When another run of the head has no check yet, Then ci wait waits for it", async () => {
  const quick = { id: 1, ...PASSED };
  const { repo } = setup(() => [
    { checks: "passing", runs: [quick, { id: 2, status: "queued" }] },
    { checks: "failing", runs: [quick, { id: 2, ...FAILED }] },
  ]);
  const result = await wait(repo);
  expect(result.code, result.stdout).toBe(1);
  expect(result.json.data.polls).toBe(2);
});

test("Given a re-run still going, When a job of the new attempt fails, Then ci wait ends at once", async () => {
  const { repo } = setup(() => [
    { checks: "failing", runs: [{ status: "in_progress", run_attempt: 2 }], jobAttempt: 2 },
  ]);
  const result = await wait(repo);
  expect(result.code, result.stdout).toBe(1);
  expect(result.json.data.polls).toBe(1);
});

test("Given a re-run that ended red with a job of the attempt before, When ci wait runs, Then that failure is the answer", async () => {
  const { repo } = setup(() => [{ checks: "failing", runs: [{ ...FAILED, run_attempt: 2 }] }]);
  const result = await wait(repo);
  expect(result.code, result.stdout).toBe(1);
  expect(result.json.data.polls).toBe(1);
});

test("Given workit ci rerun a moment ago, When the forge does not show the new attempt at all, Then ci wait waits for it, a minute at most", async () => {
  const rerun = (repo: ForgeRepo) =>
    recordReruns(repo.cwd, [
      {
        v: 1,
        at: new Date(START - 5_000).toISOString(),
        type: "ci.rerun",
        forge: "github",
        repo: "o/r",
        pr: 12,
        head: repo.head,
        runId: 1,
        check: "CI / test (ubuntu-latest)",
        reason: "flake",
        forced: false,
      },
    ]);
  const old: Poll = { checks: "failing", runs: [FAILED] };
  const started = setup(() => [
    old,
    {
      checks: "passing",
      runs: [{ ...PASSED, run_attempt: 2, run_started_at: "2026-12-30T12:00:01Z" }],
    },
  ]);
  rerun(started.repo);
  const result = await wait(started.repo);
  expect(result.code, result.stdout).toBe(0);
  expect(result.json.data.polls).toBe(2);

  const never = setup(() => [old]);
  rerun(never.repo);
  expect((await wait(never.repo)).code).toBe(1);
  expect(never.elapsed()).toBeGreaterThan(0);
  expect(never.elapsed()).toBeLessThan(3 * 60_000);
});

test("Given a forge that never shows the pushed head, When ci wait runs without --head, Then it takes the forge's head after about a minute", async () => {
  const { repo, elapsed } = setup((world) => {
    push(world);
    return [{ checks: "passing", runs: [PASSED] }];
  });
  const result = await wait(repo);
  expect(result.code, result.stdout).toBe(0);
  expect(elapsed()).toBeGreaterThanOrEqual(60_000);
  expect(elapsed()).toBeLessThan(3 * 60_000);
});
