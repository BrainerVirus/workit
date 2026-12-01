import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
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
