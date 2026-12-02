import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1012: a trunk-only repo (no develop) in a workspace copied from a git-flow
// one. `pr create` without --base follows `workit git branch`'s fallback and
// targets the trunk instead of the develop this repo does not have.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-trunk-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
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
  return { code, stdout, stderr };
};

const pull = (head: string, base: string) =>
  JSON.stringify({
    number: 12,
    html_url: "https://github.com/o/r/pull/12",
    node_id: "PR_kwNode12",
    state: "open",
    merged: false,
    draft: false,
    title: "feat: x",
    base: { ref: base },
    head: { ref: "feature/x", sha: head },
    user: { login: "octo" },
  });

const setup = () => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "gitflow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
  let base = "";
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": (call) => {
      base = call.vars.base ?? "";
      return JSON.stringify({
        number: 12,
        html_url: "https://github.com/o/r/pull/12",
        state: "open",
        head: { ref: call.vars.head, sha: "{{HEAD}}" },
      });
    },
    "GET repos/o/r/pulls/12": () => pull("{{HEAD}}", base),
    "PATCH repos/o/r/pulls/12": () => pull("{{HEAD}}", base),
  };
  const runner = replayRunner(routes, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "team", glob: `${repo.root.replaceAll("\\", "/")}/**` }],
    }),
  );
  return { repo, runner };
};

const posted = (calls: readonly Call[]) =>
  calls.filter((call) => call.method === "POST" && call.endpoint.endsWith("pulls"));

test("Given a trunk-only repo in a git-flow workspace, When pr create runs without --base, Then it targets main, not develop", async () => {
  const { repo, runner } = setup();
  const result = await run(["pr", "create", "--title", "feat: x", "--body", "Why: y"], repo.cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(posted(runner.calls).map((call) => call.vars.base)).toEqual(["main"]);
  expect(result.stderr).toContain("develop does not exist here");
  expect(result.stderr).toContain("targeting the trunk main");
  expect(result.stdout).toContain("feature/x -> main");
});

test("Given a git-flow repo that has develop, When pr create runs without --base, Then it still targets develop", async () => {
  const { repo, runner } = setup();
  repo.git("branch", "develop", "main");
  const result = await run(["pr", "create", "--title", "feat: x", "--body", "Why: y"], repo.cwd);
  expect(posted(runner.calls).map((call) => call.vars.base)).toEqual(["develop"]);
  expect(result.stderr).not.toContain("targeting the trunk");
});

test("Given develop is not in this clone and the remote cannot be asked, When pr create runs without --base, Then it is refused, not retargeted to main", async () => {
  const { repo, runner } = setup();
  repo.git("remote", "set-url", "origin", path.join(repo.root, "gone.git"));
  const result = await run(["pr", "create", "--title", "feat: x", "--body", "Why: y"], repo.cwd);
  expect(result.code).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("whether origin has it is unknown");
  expect(posted(runner.calls)).toEqual([]);
});
