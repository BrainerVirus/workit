import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { rerunLogPath } from "@/packages/workit-core/src/forge/reruns";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// `ci rerun --run <id>`: reruns the failed jobs of one named workflow run (a
// tag's release run has no PR and no branch), under the same --reason rule,
// rerun grant, record and once-per-head limit. All forge calls are replayed.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-ci-rerun-run-config-");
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

const TAG_HEAD = "d".repeat(40);
const workflowRun = (status: string, conclusion: string | null) =>
  JSON.stringify({
    id: 9,
    name: "Release",
    head_sha: TAG_HEAD,
    head_branch: "v1.2.3",
    status,
    conclusion,
    html_url: "https://github.com/o/r/actions/runs/9",
  });

const setup = (extra: Record<string, Reply> = {}, autonomy: Record<string, unknown> = {}) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "GET repos/o/r/actions/runs/9": workflowRun("completed", "failure"),
      "POST repos/o/r/actions/runs/9/rerun-failed-jobs": "",
      ...extra,
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { rerun: true, ...autonomy },
        },
      ],
    }),
  );
  return { repo, runner };
};

const posts = (calls: readonly Call[]) =>
  calls.filter((call) => call.method === "POST").map((call) => call.endpoint);
const rerunRows = (cwd: string) =>
  readFileSync(rerunLogPath(cwd)!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

test("given a failed workflow run, when ci rerun --run 9 --reason flake, then only that run's failed jobs are rerun and a row records the run", async () => {
  const { repo, runner } = setup();
  const result = await run(["ci", "rerun", "--run", "9", "--reason", "flake", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    pr: null,
    head: TAG_HEAD,
    reason: "flake",
    forced: false,
    rerun: [{ name: "Release", runId: 9, jobId: null }],
    recorded: true,
  });
  expect(posts(runner.calls)).toEqual(["repos/o/r/actions/runs/9/rerun-failed-jobs"]);
  expect(rerunRows(repo.cwd)).toEqual([
    expect.objectContaining({
      type: "ci.rerun",
      repo: "o/r",
      head: TAG_HEAD,
      runId: 9,
      check: "Release",
      reason: "flake",
    }),
  ]);
  // Once per head: a second rerun of the same run is refused without --force.
  const again = await run(["ci", "rerun", "--run", "9", "--reason", "flake", "--json"], repo.cwd);
  expect(again.code).toBe(3);
  expect(again.json().error).toContain("rerun_limit");
  expect(posts(runner.calls)).toHaveLength(1);
});

test("given ci rerun --run without --reason, or with --pr, then it is a usage error and nothing is rerun", async () => {
  const { repo, runner } = setup();
  expect((await run(["ci", "rerun", "--run", "9"], repo.cwd)).code).toBe(2);
  expect(
    (await run(["ci", "rerun", "--run", "9", "--pr", "4", "--reason", "flake"], repo.cwd)).code,
  ).toBe(2);
  expect(
    (await run(["ci", "rerun", "--run", "9", "--check", "x", "--reason", "flake"], repo.cwd)).code,
  ).toBe(2);
  expect(posts(runner.calls)).toEqual([]);
});

test("given the run passed or is still running, when ci rerun --run, then nothing is rerun", async () => {
  const green = setup({ "GET repos/o/r/actions/runs/9": workflowRun("completed", "success") });
  const passed = await run(
    ["ci", "rerun", "--run", "9", "--reason", "flake", "--json"],
    green.repo.cwd,
  );
  expect(passed.code).toBe(1);
  expect(passed.json().code).toBe("not_found");
  expect(posts(green.runner.calls)).toEqual([]);
  const busy = setup({ "GET repos/o/r/actions/runs/9": workflowRun("in_progress", null) });
  const running = await run(
    ["ci", "rerun", "--run", "9", "--reason", "flake", "--json"],
    busy.repo.cwd,
  );
  expect(running.json()).toMatchObject({
    code: "busy",
    unblock: expect.stringContaining("the same workit ci rerun again"),
  });
  expect(posts(busy.runner.calls)).toEqual([]);
});

test("given no rerun grant, when ci rerun --run, then it is blocked and nothing is rerun", async () => {
  const { repo, runner } = setup({}, { rerun: false });
  const result = await run(["ci", "rerun", "--run", "9", "--reason", "flake", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(posts(runner.calls)).toEqual([]);
});

test("given a 64-bit GitHub Actions run ID exceeding 2^31-1, when ci rerun --run 52056863034, then it is accepted and rerun; unsafe integers are still rejected", async () => {
  const largeRunId = 52056863034;
  const { repo, runner } = setup({
    [`GET repos/o/r/actions/runs/${largeRunId}`]: JSON.stringify({
      id: largeRunId,
      name: "Release",
      head_sha: TAG_HEAD,
      head_branch: "v1.2.3",
      status: "completed",
      conclusion: "failure",
      html_url: `https://github.com/o/r/actions/runs/${largeRunId}`,
    }),
    [`POST repos/o/r/actions/runs/${largeRunId}/rerun-failed-jobs`]: "",
  });
  const result = await run(
    ["ci", "rerun", "--run", String(largeRunId), "--reason", "flake", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(result.json().data).toMatchObject({
    pr: null,
    head: TAG_HEAD,
    reason: "flake",
    rerun: [{ name: "Release", runId: largeRunId, jobId: null }],
    recorded: true,
  });
  expect(posts(runner.calls)).toEqual([`repos/o/r/actions/runs/${largeRunId}/rerun-failed-jobs`]);

  // Numbers beyond Number.MAX_SAFE_INTEGER and non-positive values are still rejected.
  const tooLarge = await run(
    ["ci", "rerun", "--run", "9007199254740992", "--reason", "flake", "--json"],
    repo.cwd,
  );
  expect(tooLarge.code).toBe(2);
  expect(tooLarge.json().error).toContain("--run must be a positive integer");
});

test("given the run still has jobs going, when ci rerun --run, then it says that it waits and reruns once the run is over", async () => {
  let reads = 0;
  const { repo, runner } = setup({
    "GET repos/o/r/actions/runs/9": () => {
      reads += 1;
      return reads < 3 ? workflowRun("in_progress", null) : workflowRun("completed", "failure");
    },
  });
  const result = await run(["ci", "rerun", "--run", "9", "--reason", "flake", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  expect(result.stderr).toContain("still in progress; waiting for it for up to 20m");
  expect(posts(runner.calls)).toEqual(["repos/o/r/actions/runs/9/rerun-failed-jobs"]);
});
