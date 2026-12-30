import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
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

// #773 item 4: `workit ci wait --ref` is branch-only, so an agent waiting on
// the CI a pushed tag started fell back to `gh run watch`. `--tag <t>` waits
// on the tag's push runs (the read `release tag --wait` uses). All forge
// calls are replayed stubs.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-ci-wait-tag-config-");
  configDir = configHome.configDir;
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const RUNS = "GET repos/o/r/actions/runs?branch=v1.2.3&event=push&per_page=20";
const runsReply = (
  runs: Array<{ id: number; status: string; conclusion: string | null; name?: string }>,
) =>
  JSON.stringify({
    workflow_runs: runs.map((entry) => ({
      id: entry.id,
      name: entry.name ?? "Release",
      head_branch: "v1.2.3",
      status: entry.status,
      conclusion: entry.conclusion,
      html_url: `https://github.com/o/r/actions/runs/${entry.id}`,
    })),
  });

const TAG_WORKFLOW = "on:\n  push:\n    tags: ['v*']\njobs: {}\n";
const BRANCH_WORKFLOW =
  "on:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\njobs: {}\n";

/** A repo whose tag v1.2.3 carries `workflow` as its only workflow file. */
const setup = (workflow: string, routes: Record<string, Reply>) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const dir = path.join(repo.cwd, ".github", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "ci.yml"), workflow);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "workflow");
  repo.git("tag", "-a", "v1.2.3", "-m", "v1.2.3");
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      ...routes,
    },
    repo.subs,
  );
  const slept: number[] = [];
  let clock = 0;
  Object.assign(forgeDeps, {
    runner,
    sleep: async (ms: number) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
        },
      ],
    }),
  );
  return { repo, runner, slept };
};

test("given the tag's release run is in progress and then passes, when ci wait --tag v1.2.3, then it waits on it and exits 0", async () => {
  let reads = 0;
  const { repo, slept } = setup(TAG_WORKFLOW, {
    [RUNS]: () => {
      reads += 1;
      return reads === 1
        ? runsReply([{ id: 9, status: "in_progress", conclusion: null }])
        : runsReply([{ id: 9, status: "completed", conclusion: "success" }]);
    },
  });
  const result = await run(["ci", "wait", "--tag", "v1.2.3", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(slept.length).toBe(1);
  expect(result.json().data).toMatchObject({
    state: "ready",
    reason: "runs_passed",
    target: "tag",
    tag: "v1.2.3",
    runs: [{ id: 9, name: "Release", state: "passing" }],
  });
});

test("given a tag run fails, when ci wait --tag, then it exits non-zero naming the failing run and the ci rerun --run command", async () => {
  const { repo } = setup(TAG_WORKFLOW, {
    [RUNS]: runsReply([
      { id: 9, status: "completed", conclusion: "failure" },
      { id: 10, status: "completed", conclusion: "success", name: "Docs" },
    ]),
  });
  const result = await run(["ci", "wait", "--tag", "v1.2.3", "--json"], repo.cwd);
  expect(result.code).toBe(1);
  const body = result.json();
  expect(body.code).toBe("failed");
  expect(body.error).toContain("Release (run 9");
  expect(body.error).not.toContain("Docs");
  expect(body.unblock).toContain("workit ci rerun --run 9 --reason flake");
});

test("given no workflow at the tag runs on a tag push, when ci wait --tag, then it says so at once without sleeping", async () => {
  const { repo, slept } = setup(BRANCH_WORKFLOW, { [RUNS]: runsReply([]) });
  const result = await run(["ci", "wait", "--tag", "v1.2.3", "--json"], repo.cwd);
  expect(slept).toEqual([]);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", reason: "no_ci", runs: [] });
  const human = await run(["ci", "wait", "--tag", "v1.2.3"], repo.cwd);
  expect(human.stdout).toContain("no workflow");
});

test("given a tag-triggered workflow whose run never shows up, when ci wait --tag times out, then it is pending (exit 4), not a pass", async () => {
  const { repo, slept } = setup(TAG_WORKFLOW, { [RUNS]: runsReply([]) });
  const result = await run(
    ["ci", "wait", "--tag", "v1.2.3", "--timeout", "2m", "--json"],
    repo.cwd,
  );
  expect(slept.length).toBeGreaterThan(0);
  expect(result.code).toBe(4);
  expect(result.json().code).toBe("pending");
});

test("given --tag with --pr or --branch, when ci wait runs, then it is a usage error", async () => {
  const { repo } = setup(TAG_WORKFLOW, {});
  const result = await run(["ci", "wait", "--tag", "v1.2.3", "--branch", "main"], repo.cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("--tag");
});

test("Given workit ci rerun --run a moment ago, When the tag's run still shows the attempt before, Then ci wait --tag waits for the new one (#1525)", async () => {
  let polls = 0;
  const redThenGreen = () =>
    runsReply([{ id: 9, status: "completed", conclusion: polls++ ? "success" : "failure" }]);
  const { repo, runner } = setup(TAG_WORKFLOW, { [RUNS]: redThenGreen });
  const sha = repo.git("rev-parse", "HEAD");
  const onHead = () =>
    JSON.stringify({
      workflow_runs: [
        {
          id: 9,
          name: "Release",
          head_sha: sha,
          status: "completed",
          run_attempt: polls,
          run_started_at: polls < 2 ? "1969-12-31T23:00:00Z" : "1970-01-01T00:00:01Z",
        },
      ],
    });
  forgeDeps.runner = (bin, args, options) =>
    args[1] === `repos/o/r/actions/runs?head_sha=${sha}&per_page=100`
      ? { status: 0, stdout: onHead(), stderr: "", timedOut: false, missing: false }
      : runner(bin, args, options);
  recordReruns(repo.cwd, [
    {
      v: 1,
      at: new Date(0).toISOString(),
      type: "ci.rerun",
      forge: "github",
      repo: "o/r",
      pr: null,
      branch: null,
      head: sha,
      runId: 9,
      check: "Release",
      reason: "flake",
      forced: false,
    },
  ]);
  const result = await run(["ci", "wait", "--tag", "v1.2.3", "--json"], repo.cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(result.json().data).toMatchObject({ state: "ready", polls: 2 });
});
