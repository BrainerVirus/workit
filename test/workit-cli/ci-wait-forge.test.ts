import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type ForgeRepo,
} from "@/test/shared/helpers/forge-replay";

// #1053: a PR whose CI passed while the forge still settles (`babysit:
// wait-forge`: mergeability computing, a merge queue) is waited on by one
// `workit ci wait`, not by a model looping `sleep && pr status`.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-ci-wait-forge-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const repo of repos.splice(0)) repo.cleanup();
});

const STATUS = 'graphql status {"owner":"o","name":"r","number":"12"}';

type PrFields = {
  mergeable?: string;
  mergeStateStatus?: string;
  isInMergeQueue?: boolean;
  state?: string;
};

/** The passing PR fixture (green CI) with `fields` overridden. */
const pr = (fields: PrFields): string => {
  const doc = JSON.parse(fixture("github/pr-passing.json"));
  Object.assign(doc.data.repository.pullRequest, fields);
  return JSON.stringify(doc);
};

/** A GitHub PR whose status poll n (from 0) replies `polls[min(n, last)]`. */
const setup = (polls: PrFields[]) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  let calls = 0;
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/main": JSON.stringify({ name: "main", protected: false }),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "graphql find": fixture("github/find-pr.json"),
      [STATUS]: () => pr(polls[Math.min(calls++, polls.length - 1)]),
    },
    repo.subs,
  );
  let clock = Date.parse("2026-06-01T12:00:00Z");
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return { repo, calls: () => calls };
};

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await main(argv, io);
  const envelope = JSON.parse(stdout);
  return { code, stdout, data: envelope.data, message: envelope.message ?? envelope.error };
};

const unknown: PrFields = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };

test("Given green CI and mergeability unknown, When ci wait, Then it keeps polling until mergeability settles and exits 0 ready", async () => {
  const { repo, calls } = setup([unknown, unknown, {}]);
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  expect(result.data).toMatchObject({ state: "ready", reason: "passing", polls: 3 });
  expect(result.data.status.babysit).toBe("ready");
  expect(calls()).toBeGreaterThanOrEqual(3);
});

test("Given a merge queue entry still pending past the timeout, When ci wait, Then it exits 4 naming wait-forge", async () => {
  const { repo } = setup([{ isInMergeQueue: true }]);
  const result = await run(["ci", "wait", "--timeout", "10m", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(4);
  expect(result.data).toMatchObject({ state: "in_progress", reason: "forge_settling" });
  expect(result.data.elapsedMs).toBeGreaterThanOrEqual(10 * 60_000);
  expect(result.message).toContain("wait-forge: the PR is in the merge queue");
});

test("Given a merge queue entry that lands while ci wait polls, When it merges, Then the wait exits 0 merged", async () => {
  const { repo } = setup([{ isInMergeQueue: true }, { isInMergeQueue: true }, { state: "MERGED" }]);
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  expect(result.data).toMatchObject({ state: "ready", reason: "merged" });
});

test("Given a PR already merged, When ci wait, Then it is still blocked, unchanged", async () => {
  const { repo } = setup([{ state: "MERGED" }]);
  const result = await run(["ci", "wait", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.data).toMatchObject({ state: "blocked", reason: "pr_merged" });
});
