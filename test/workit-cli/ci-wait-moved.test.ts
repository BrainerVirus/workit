import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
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
} from "@/test/shared/helpers/forge-replay";

// #1384: `ci wait --head <sha>` on a PR whose head is another one waited until
// its timeout, and held back the wait for the real head.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-ci-wait-moved-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const repo of repos.splice(0)) repo.cleanup();
});

/** PR 12 with green CI, at the head `headAt` gives for each poll (from 0). */
const setup = (headAt: (poll: number, repo: ForgeRepo) => string) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  let polls = 0;
  let clock = 0;
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "graphql find": fixture("github/find-pr.json"),
      'graphql status {"owner":"o","name":"r","number":"12"}': () =>
        fixture("github/pr-passing.json").replaceAll("{{HEAD}}", headAt(polls++, repo)),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return { repo, polls: () => polls, clock: () => clock };
};

const wait = async (repo: ForgeRepo, head: string) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd: repo.cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const argv = ["ci", "wait", "--pr", "12", "--head", head, "--timeout", "40m", "--json"];
  const code = await main(argv, io);
  return { code, stdout, json: () => JSON.parse(stdout) };
};

/** A commit on top of feature/x, as a push of this checkout leaves it. */
const pushed = (repo: ForgeRepo): string => {
  repo.git("commit", "-q", "--allow-empty", "-m", "more");
  const sha = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/feature/x", sha);
  return sha;
};

test("Given a PR whose head moved past the one waited for, When ci wait --head runs, Then it ends on the first poll, exits 3 and names both heads", async () => {
  const world = setup((_, repo) => repo.head);
  const old = world.repo.git("rev-parse", "HEAD^");
  world.repo.git("update-ref", "refs/remotes/origin/feature/x", world.repo.head);
  const result = await wait(world.repo, old);
  expect(result.code, result.stdout).toBe(3);
  expect(result.json()).toMatchObject({
    code: "blocked",
    data: {
      state: "blocked",
      reason: "head_mismatch",
      waitedHead: old,
      head: world.repo.head,
      polls: 1,
    },
  });
  expect(result.json().error).toContain(old);
  expect(result.json().error).toContain(world.repo.head);
  expect(result.json().unblock).toContain(`workit ci wait --pr 12 --head ${world.repo.head}`);
  expect(world.clock()).toBe(0);
});

test("Given somebody else's push after this checkout's own, When ci wait --head runs, Then it ends at once too", async () => {
  const world = setup(() => "f".repeat(40));
  const result = await wait(world.repo, pushed(world.repo));
  expect(result.code, result.stdout).toBe(3);
  expect(world.polls()).toBe(1);
});

test("Given a forge that still reports the head from before the push, When ci wait --head runs, Then it waits for the pushed head, and its marker never names the old one", async () => {
  const markers: string[] = [];
  let next = "";
  const world = setup((poll, repo) => {
    markers.push(
      JSON.parse(readFileSync(path.join(repo.cwd, ".git/workit/ci-waits/pr-12.json"), "utf8")).head,
    );
    return poll < 2 ? repo.head : next;
  });
  next = pushed(world.repo);
  const result = await wait(world.repo, next);
  expect(result.code, result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({ reason: "passing", polls: 3 });
  expect(markers).toEqual([next, next, next]);
});

test("Given an own force push that drops the last commit, and a forge that still reports it, When ci wait --head runs, Then it waits for the pushed head", async () => {
  let dropped = "";
  const world = setup((poll, repo) => (poll < 2 ? repo.head : dropped));
  dropped = world.repo.git("rev-parse", "HEAD^");
  world.repo.git("update-ref", "refs/remotes/origin/feature/x", dropped);
  const result = await wait(world.repo, dropped);
  expect(result.code, result.stdout).toBe(0);
  expect(result.json().data.polls).toBe(3);
});

test("Given no tracking ref for the PR's branch (a fork), When the head is another, Then it waits the minute and does not call that one the PR's head now", async () => {
  const world = setup(() => "f".repeat(40));
  world.repo.git("update-ref", "-d", "refs/remotes/origin/feature/x");
  const result = await wait(world.repo, world.repo.head);
  expect(result.code, result.stdout).toBe(3);
  expect(world.clock()).toBeGreaterThanOrEqual(60_000);
  expect(world.clock()).toBeLessThan(3 * 60_000);
  expect(result.json().error).toContain("the forge still reports");
  expect(result.json().unblock).toStartWith(`workit ci wait --pr 12 --head ${world.repo.head}`);
  expect(result.stdout).not.toContain("the PR's head now");
});

test("Given a forge that never reports the pushed head, When ci wait --head runs, Then it ends after about a minute, not at its timeout", async () => {
  const world = setup((_, repo) => repo.head);
  const result = await wait(world.repo, pushed(world.repo));
  expect(result.code, result.stdout).toBe(3);
  expect(result.json().data.reason).toBe("head_mismatch");
  expect(world.clock()).toBeLessThan(3 * 60_000);
});
