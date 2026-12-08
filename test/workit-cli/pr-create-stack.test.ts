import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { STACK_VERSION, writeStack } from "@/packages/workit-core/src/stack";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1049: a branch a recorded stack places on a parent opens its PR against
// that parent, and an explicit --base elsewhere is refused before any PR opens.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-stack-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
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

const pull = (head: string, ref: string, base: string) =>
  JSON.stringify({
    number: 12,
    html_url: "https://github.com/o/r/pull/12",
    node_id: "PR_kwNode12",
    state: "open",
    merged: false,
    draft: false,
    title: "feat: x",
    base: { ref: base },
    head: { ref, sha: head },
    user: { login: "octo" },
  });

const entry = (branch: string, parent: string) => ({
  branch,
  parent,
  pr: null,
  lastHead: null,
  lastParentHead: null,
  patchId: null,
  merged: null,
});

/** feature/a on main, feature/x on feature/a, recorded as stack `s`. */
const setup = (options: { stacked?: boolean } = {}) => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  repo.git("branch", "feature/a", "main");
  repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/a");
  let base = "";
  let head = "";
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": (call) => {
      base = call.vars.base ?? "";
      head = call.vars.head ?? "";
      return JSON.stringify({
        number: 12,
        html_url: "https://github.com/o/r/pull/12",
        state: "open",
        head: { ref: head, sha: "{{HEAD}}" },
      });
    },
    "GET repos/o/r/pulls/12": () => pull("{{HEAD}}", head, base),
    "PATCH repos/o/r/pulls/12": () => pull("{{HEAD}}", head, base),
  };
  const runner = replayRunner(routes, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "team", glob: `${repo.root.replaceAll("\\", "/")}/**` }],
    }),
  );
  if (options.stacked !== false)
    expect(
      writeStack(repo.cwd, {
        v: STACK_VERSION,
        name: "s",
        trunk: "main",
        forge: "github",
        repo: "o/r",
        branches: [entry("feature/a", "main"), entry("feature/x", "feature/a")],
        updatedAt: "",
      }).ok,
    ).toBe(true);
  return { repo, runner };
};

const posted = (calls: readonly Call[]) =>
  calls.filter((call) => call.method === "POST" && call.endpoint.endsWith("pulls"));

test("Given a recorded stack a -> x, When pr create --fill runs on x without --base, Then the PR opens against a", async () => {
  const { repo, runner } = setup();
  const result = await run(["pr", "create", "--fill"], repo.cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(posted(runner.calls).map((call) => call.vars.base)).toEqual(["feature/a"]);
  expect(result.stdout).toContain("feature/x -> feature/a");
});

test("Given the same stack, When pr create --base main runs on x, Then it is refused naming parent a and a Retry as: with --base a", async () => {
  const { repo, runner } = setup();
  const result = await run(
    ["pr", "create", "--base", "main", "--title", "feat: x", "--body", "Why: y"],
    repo.cwd,
  );
  expect(result.code).not.toBe(0);
  const out = result.stdout + result.stderr;
  expect(out).toContain("feature/a");
  expect(out).toContain(
    "Retry as: workit pr create --base feature/a --title 'feat: x' --body 'Why: y'",
  );
  expect(posted(runner.calls)).toEqual([]);
});

test("Given the same stack, When pr create --base names the recorded parent, Then it opens against it", async () => {
  const { repo, runner } = setup();
  const result = await run(
    ["pr", "create", "--base", "feature/a", "--title", "feat: x", "--body", "Why: y"],
    repo.cwd,
  );
  expect(result.code, result.stderr).toBe(0);
  expect(posted(runner.calls).map((call) => call.vars.base)).toEqual(["feature/a"]);
});

test("Given a branch in no recorded stack, When pr create runs without --base, Then it targets the workspace default", async () => {
  const { repo, runner } = setup({ stacked: false });
  const result = await run(["pr", "create", "--title", "feat: x", "--body", "Why: y"], repo.cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(posted(runner.calls).map((call) => call.vars.base)).toEqual(["main"]);
});

test("Given the stack's bottom branch a (parent = trunk), When pr create runs without --base, Then it targets the trunk", async () => {
  const { repo, runner } = setup();
  repo.git("switch", "-q", "feature/a");
  repo.git("commit", "-q", "--allow-empty", "-m", "a");
  repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/a");
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
  const result = await run(["pr", "create", "--title", "feat: a", "--body", "Why: y"], repo.cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(posted(runner.calls).map((call) => call.vars.base)).toEqual(["main"]);
});

test("Given the same stack, When pr create --base=main (one word) runs on x, Then it is refused with a Retry as: --base feature/a", async () => {
  const { repo, runner } = setup();
  const result = await run(
    ["pr", "create", "--base=main", "--title", "feat: x", "--body", "Why: y"],
    repo.cwd,
  );
  expect(result.code).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("Retry as: workit pr create --base feature/a");
  expect(result.stdout + result.stderr).toContain("workit stack sync");
  expect(posted(runner.calls)).toEqual([]);
});

test("Given the recorded parent branch was deleted locally and on origin, When pr create runs on x without --base, Then it targets the workspace default", async () => {
  const { repo, runner } = setup();
  repo.git("branch", "-D", "feature/a");
  repo.git("update-ref", "-d", "refs/remotes/origin/feature/a");
  const result = await run(["pr", "create", "--title", "feat: x", "--body", "Why: y"], repo.cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(posted(runner.calls).map((call) => call.vars.base)).toEqual(["main"]);
});
