import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1003: two PRs merged on `checks none: 0 failing, 0 pending, 0 passing`
// right after a push. Where the repository runs CI, an empty check set is
// checks still to register: `ci wait` keeps waiting up to its bound and
// fails naming the empty set; `pr status` is never READY on it.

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

const emptyRollup = (): string => {
  const doc = JSON.parse(fixture("github/pr-passing.json"));
  doc.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [];
  return JSON.stringify(doc);
};

/** A PR whose head defines a GitHub Actions workflow (or not), on an unprotected base. */
const setup = (status: Reply, options: { workflows: boolean }) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  if (options.workflows) {
    mkdirSync(path.join(repo.cwd, ".github/workflows"), { recursive: true });
    writeFileSync(path.join(repo.cwd, ".github/workflows/ci.yml"), "on: [pull_request]\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "ci");
    repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
  }
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/main": JSON.stringify({ name: "main", protected: false }),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "graphql find": fixture("github/find-pr.json"),
      [STATUS]: status,
    },
    repo.subs,
  );
  let clock = 0;
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return { repo, runner };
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
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

test("Given CI runs here and the head has no check, When ci wait, Then it waits to its bound and exits non-zero naming the empty set", async () => {
  const { repo } = setup(emptyRollup(), { workflows: true });
  const result = await run(["ci", "wait", "--timeout", "20m", "--json"], repo.cwd);
  expect(result.code).toBe(4);
  const data = result.json().data;
  expect(data).toMatchObject({ state: "in_progress", reason: "checks_not_registered" });
  // It waited past the no-CI grace, to the bound, not for 2 minutes.
  expect(data.elapsedMs).toBeGreaterThanOrEqual(20 * 60_000);
  expect(data.status.checks).toMatchObject({
    state: "pending",
    failing: [],
    pending: [],
    passing: 0,
    ciConfigured: true,
  });
  const human = await run(["ci", "wait", "--timeout", "5m"], repo.cwd);
  expect(human.code).toBe(4);
  expect(human.stdout + human.stderr).toContain(
    "the check set is empty (0 failing, 0 pending, 0 passing)",
  );
});

test("Given a first poll on a head with no CI, When a push adds the first workflow, Then the next polls read the new head afresh and wait, never ready", async () => {
  let polls = 0;
  const { repo } = setup(
    () => {
      polls += 1;
      // After the first poll the PR head moves to a commit that adds a workflow.
      if (polls === 2) {
        mkdirSync(path.join(repo.cwd, ".github/workflows"), { recursive: true });
        writeFileSync(path.join(repo.cwd, ".github/workflows/ci.yml"), "on: pull_request\n");
        repo.git("add", "-A");
        repo.git("commit", "-q", "-m", "ci");
        repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
      }
      return emptyRollup();
    },
    { workflows: false },
  );
  const result = await run(["ci", "wait", "--timeout", "20m", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(4);
  expect(result.json().data).toMatchObject({
    state: "in_progress",
    reason: "checks_not_registered",
  });
  expect(result.json().data.status.checks).toMatchObject({ state: "pending", ciConfigured: true });
});

test("Given the only workflow is path-filtered away from this PR, When ci wait and pr status, Then no CI runs on it: ready after the grace, and the status says why", async () => {
  const { repo } = setup(emptyRollup(), { workflows: false });
  mkdirSync(path.join(repo.cwd, ".github/workflows"), { recursive: true });
  writeFileSync(
    path.join(repo.cwd, ".github/workflows/docs.yml"),
    "on:\n  pull_request:\n    paths: ['docs/**']\n",
  );
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "docs ci");
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
  const wait = await run(["ci", "wait", "--json"], repo.cwd);
  expect(wait.code, wait.stdout).toBe(0);
  expect(wait.json().data).toMatchObject({ state: "ready", reason: "no_checks" });
  expect(wait.json().data.status.checks).toMatchObject({
    state: "none",
    ciConfigured: false,
    ciReason: "no workflow runs on this PR: paths filter",
  });
  const human = await run(["pr", "status"], repo.cwd);
  expect(human.stdout).toContain(
    "checks none: 0 failing, 0 pending, 0 passing (no workflow runs on this PR: paths filter)",
  );
});

test("Given CI runs here and checks register late, When ci wait, Then it waits for them and passes on them", async () => {
  let polls = 0;
  const { repo } = setup(
    () => {
      polls += 1;
      return polls <= 6 ? emptyRollup() : fixture("github/pr-passing.json");
    },
    { workflows: true },
  );
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", reason: "checks_passing", polls: 7 });
});

test("Given CI runs here and the head has no check, When pr status, Then it is WAITING_CI with babysit wait, never READY", async () => {
  const { repo } = setup(emptyRollup(), { workflows: true });
  const json = await run(["pr", "status", "--json"], repo.cwd);
  expect(json.json().data).toMatchObject({
    checks: { state: "pending", ciConfigured: true },
    blockers: ["checks_not_registered"],
    next: "WAITING_CI",
    babysit: "wait",
  });
  const human = await run(["pr", "status"], repo.cwd);
  expect(human.stdout).toContain("checks pending: 0 failing, 0 pending, 0 passing");
  expect(human.stdout).toContain("blockers: checks_not_registered");
  expect(human.stdout).not.toContain("next: READY");
});

test("Given a repository with no CI at all, When ci wait, Then it says no CI is configured after the grace, unchanged", async () => {
  const { repo } = setup(emptyRollup(), { workflows: false });
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", reason: "no_checks" });
  expect(result.json().data.status.checks).toMatchObject({ state: "none", ciConfigured: false });
});

test("Given checks present and passing, When ci wait and pr status, Then both are unchanged (ready)", async () => {
  const { repo } = setup(fixture("github/pr-passing.json"), { workflows: true });
  const wait = await run(["ci", "wait", "--json"], repo.cwd);
  expect(wait.code).toBe(0);
  expect(wait.json().data).toMatchObject({ state: "ready", reason: "checks_passing", polls: 1 });
  const status = await run(["pr", "status", "--json"], repo.cwd);
  expect(status.json().data).toMatchObject({ checks: { state: "passing" }, next: "READY" });
});

test("Given a repository with no CI at all, When pr status prints, Then the checks line says no CI is configured", async () => {
  const { repo } = setup(emptyRollup(), { workflows: false });
  const human = await run(["pr", "status"], repo.cwd);
  expect(human.stdout).toContain("checks none: 0 failing, 0 pending, 0 passing (no CI configured)");
});

test("Given CI runs here and the head has no check, When pr status prints, Then the checks line names checks_not_registered", async () => {
  const { repo } = setup(emptyRollup(), { workflows: true });
  const human = await run(["pr", "status"], repo.cwd);
  expect(human.stdout).toContain(
    "checks pending: 0 failing, 0 pending, 0 passing (checks_not_registered:",
  );
});

// ci wait --branch <b> with no PR: the branch's push runs (#912).

const branchChecksReply = (oid: string, nodes: unknown[]): string =>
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

/**
 * Branch `ci` (no PR) whose tip defines `workflow` (or nothing); each poll's
 * checks in turn. `tip: "remote"` pushes the tip from another clone, so this
 * checkout lacks it; `tip: "nowhere"` reports a commit no remote has.
 */
const setupBranch = (
  workflow: string | null,
  polls: unknown[][],
  options: { tip?: "local" | "remote" | "nowhere" } = {},
) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  repo.git("switch", "-q", "-c", "ci");
  let tip: string;
  if (options.tip === "nowhere") tip = "4".repeat(40);
  else if (options.tip === "remote") {
    const other = path.join(repo.root, "other");
    const sh = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    sh(repo.root, "clone", "-q", "-b", "feature/x", path.join(repo.root, "remote.git"), other);
    writeFileSync(path.join(other, "remote.txt"), "r\n");
    sh(other, "add", "-A");
    sh(other, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "r");
    sh(other, "push", "-q", "origin", "HEAD:refs/heads/ci");
    tip = sh(other, "rev-parse", "HEAD");
  } else {
    if (workflow !== null) {
      mkdirSync(path.join(repo.cwd, ".github/workflows"), { recursive: true });
      writeFileSync(path.join(repo.cwd, ".github/workflows/ci.yml"), workflow);
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", "ci");
    }
    tip = repo.git("rev-parse", "HEAD");
  }
  let poll = 0;
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/ci": JSON.stringify({ name: "ci", protected: false }),
      "GET repos/o/r/rules/branches/ci": "[]",
      "graphql find": JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }),
      "graphql branch-checks": () =>
        branchChecksReply(tip, polls[Math.min(poll++, polls.length - 1)] ?? []),
    },
    repo.subs,
  );
  let clock = 0;
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return { repo, tip };
};

test("Given push CI runs on the branch and its tip has no check, When ci wait --branch, Then it waits to its bound and exits 4 naming the empty set", async () => {
  const { repo } = setupBranch("on: push\n", [[]]);
  const result = await run(
    ["ci", "wait", "--branch", "ci", "--timeout", "20m", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout + result.stderr).toBe(4);
  const envelope = result.json();
  expect(envelope.data).toMatchObject({
    state: "in_progress",
    reason: "checks_not_registered",
    target: "branch",
    checks: [],
  });
  expect(envelope.data.elapsedMs).toBeGreaterThanOrEqual(20 * 60_000);
  expect(envelope.message ?? envelope.error ?? JSON.stringify(envelope)).toContain(
    "the check set is empty (0 failing, 0 pending, 0 passing)",
  );
});

test("Given push CI runs on the branch and checks register late, When ci wait --branch, Then it passes on them", async () => {
  const { repo } = setupBranch("on: push\n", [[], [], [], [], [], [passingRun]]);
  const result = await run(["ci", "wait", "--branch", "ci", "--json"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", target: "branch", polls: 6 });
});

test("Given the branch's only workflow is pull_request-triggered, When ci wait --branch sees no check, Then the no-CI path is unchanged (ready after the grace)", async () => {
  const { repo } = setupBranch("on:\n  pull_request:\n", [[]]);
  const result = await run(["ci", "wait", "--branch", "ci"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("CI none: no checks reported on ci");
});

test("Given a CI-less branch whose tip is only on the remote, When ci wait --branch, Then it fetches the tip by id and ends CI none after the grace", async () => {
  const { repo, tip } = setupBranch(null, [[]], { tip: "remote" });
  expect(() => repo.git("cat-file", "-e", `${tip}^{commit}`)).toThrow();
  const result = await run(["ci", "wait", "--branch", "ci"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("CI none: no checks reported on ci");
});

test("Given a tip no remote has, When ci wait --branch sees no check, Then it waits to its bound and says push CI is unknown, not that it runs", async () => {
  const { repo } = setupBranch(null, [[]], { tip: "nowhere" });
  const result = await run(
    ["ci", "wait", "--branch", "ci", "--timeout", "10m", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout + result.stderr).toBe(4);
  const envelope = result.json();
  expect(envelope.data).toMatchObject({ reason: "checks_not_registered" });
  const text = envelope.message ?? envelope.error ?? JSON.stringify(envelope);
  expect(text).toContain("whether CI runs on a push to ci is unknown");
  expect(text).not.toContain("this repository runs CI on push");
});
