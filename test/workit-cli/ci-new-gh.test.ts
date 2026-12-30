import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import type { CliRun, ForgeRunner } from "@/packages/workit-core/src/forge/exec";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  replyError,
  type ForgeRepo,
} from "@/test/shared/helpers/forge-replay";

// #1525: `gh` 2.108 refuses to print an answer with terminal escape sequences
// unless told to, and every Actions log holds them; an older gh does not know
// the flag. The refusal, the hint and the log lines are the real ones.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-ci-new-gh-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const repo of repos.splice(0)) repo.cleanup();
});

const FLAG = "--allow-escape-sequences";
const LOG = [
  "2026-12-30T15:16:26.7841000Z ##[group]Run bun scripts/test.ts ci ubuntu",
  '2026-12-30T15:16:26.7842648Z \u001b[36;1mbun scripts/test.ts ci ubuntu "$SHARD/6"\u001b[0m',
  "2026-12-30T15:17:29.7210550Z \u001b]8;;https://example.test\u001b\\a link\u001b]8;;\u001b\\ and \u001b(Ba charset\u0007",
  "2026-12-30T15:18:34.8801519Z ##[error]Process completed with exit code 1.",
  "",
].join("\n");

/** gh 2.108: the status is read, the body is held back. */
const newGh = (runner: ForgeRunner): ForgeRunner => {
  return (bin, args, options) =>
    args.some((arg) => arg.endsWith("/logs")) && !args.includes(FLAG)
      ? {
          ...replyError(
            `the response contains terminal escape sequences; pass ${FLAG} to output it anyway\n`,
          ),
          http: { status: 200, headers: {} },
        }
      : runner(bin, args, options);
};

/** gh 2.45: no such flag. */
const oldGh = (runner: ForgeRunner): ForgeRunner => {
  return (bin, args, options) =>
    args.includes(FLAG)
      ? replyError(`unknown flag: ${FLAG}\n\nUsage:  gh api <endpoint> [flags]\n`)
      : runner(bin, args, options);
};

const HINT = `hint: if you need to wait for this pull request to be reviewed, merged, or closed before continuing, use this instead of polling:
    gh event listen --resource https://github.com/o/r/pull/12 --event com.github.pull_request.state.changed.v1
  - It prints the first event as a JSON line on stdout and exits; run it again to wait for the next one.
  - See \`gh event listen --help\` for other event types.
`;
const hinting = (runner: ForgeRunner): ForgeRunner => {
  return (bin, args, options) => {
    const run = runner(bin, args, options);
    return run.status === 0 ? { ...run, stderr: HINT } : run;
  };
};

const setup = (gh: (runner: ForgeRunner) => ForgeRunner, log: string | CliRun = LOG) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const runner = gh(
    replayRunner(
      {
        "GET user": fixture("github/user.json"),
        "GET repos/o/r": fixture("github/repo.json"),
        "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
        "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
        "graphql find": fixture("github/find-pr.json"),
        'graphql status {"owner":"o","name":"r","number":"12"}': fixture(
          "github/pr-failing-thread.json",
        ),
        "GET repos/o/r/actions/jobs/102/logs": log,
      },
      repo.subs,
    ),
  );
  let clock = 0;
  Object.assign(forgeDeps, {
    runner,
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  });
  return repo.cwd;
};

const run = async (cwd: string, ...argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: process.env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr };
};

/** Every control character but the line feed. */
const CONTROL = /(?!\n)\p{Cc}/u;

for (const [name, gh] of [
  ["a gh that holds back escape sequences", newGh],
  ["a gh that does not know the flag", oldGh],
] as const)
  test(`Given ${name}, When ci logs --failed runs, Then it shows the end of the log without them`, async () => {
    const result = await run(setup(gh), "ci", "logs", "--failed");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('  bun scripts/test.ts ci ubuntu "$SHARD/6"\n');
    expect(result.stdout).toContain("  a link and a charset\n");
    expect(result.stdout).toContain("  ##[error]Process completed with exit code 1.\n");
    expect(result.stdout).not.toMatch(CONTROL);
  });

test("Given a new gh and a failed job, When ci wait ends, Then its answer holds the log", async () => {
  const result = await run(setup(newGh), "ci", "wait", "--json");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).data.status.checks.failing[0].logTail).toContain(
    "##[error]Process completed with exit code 1.",
  );
});

test("Given a log that cannot be read, When ci logs and pr status run, Then one line says what to do", async () => {
  const cwd = setup((runner) => runner, replyError("gh: Not Found (HTTP 404)"));
  for (const argv of [
    ["ci", "logs", "--failed"],
    ["pr", "status"],
  ]) {
    const result = await run(cwd, ...argv);
    const line = result.stdout.split("\n").find((value) => value.includes("job 102 log"));
    expect(line).toContain("was not found");
    expect(line).toContain("gh run view --job 102 --log-failed -R github.com/o/r");
  }
});

test("Given a gh that is logged out, When a log cannot be read, Then the line names the login", async () => {
  const cwd = setup((runner) => runner, replyError("gh: Bad credentials (HTTP 401)"));
  const result = await run(cwd, "ci", "logs", "--failed");
  expect(result.stdout).toContain("gh auth login --hostname github.com");
});

test("Given a gh that prints a hint on stderr of each call that worked, When the verbs run, Then none of it is shown or read", async () => {
  const cwd = setup(hinting);
  for (const argv of [
    ["ci", "logs", "--failed"],
    ["ci", "wait"],
    ["ci", "wait", "--json"],
    ["pr", "status"],
    ["pr", "status", "--json"],
  ]) {
    const result = await run(cwd, ...argv);
    expect(result.stdout).toContain("##[error]Process completed with exit code 1.");
    expect(result.stdout + result.stderr).not.toMatch(/gh event|hint: if you need/u);
  }
});
