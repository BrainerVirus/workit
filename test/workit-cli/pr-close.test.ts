// `workit pr close` (#1445): closes an open PR/MR via GitHub or GitLab,
// optionally posting a comment first, verified afterwards; idempotent on an
// already-closed PR, refuses merged PRs, enforces the `pr` grant, `--others-pr`,
// and outgoing secret scanning.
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
  replyError,
  type ForgeRepo,
} from "@/test/shared/helpers/forge-replay";

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-close-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
  rmSync(path.join(configHome.configDir, "workspaces.seal.json"), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const run = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_SESSION_ID: "agent-1", ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const ghPr = (state: "open" | "closed", merged = false, author = "octo") =>
  JSON.stringify({
    number: 12,
    html_url: "https://github.com/o/r/pull/12",
    title: "feat(cli): demo",
    draft: false,
    state,
    merged,
    base: { ref: "main" },
    head: { ref: "feature/x" },
    user: { login: author },
  });

const glMr = (state: "opened" | "closed" | "merged", author = "octo") =>
  JSON.stringify({
    iid: 7,
    web_url: "https://gitlab.com/g/p/-/merge_requests/7",
    title: "feat(cli): demo",
    draft: false,
    state,
    target_branch: "main",
    source_branch: "feature/x",
    author: { username: author },
  });

const seq = (replies: string[]) => {
  let index = 0;
  return () => replies[Math.min(index++, replies.length - 1)];
};

test("Given an open GitHub PR authored by the login, When workit pr close --comment runs, Then it posts the comment, closes the PR, and verifies closed state", async () => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/pulls/12": seq([ghPr("open"), ghPr("closed")]),
      "POST repos/o/r/issues/12/comments": JSON.stringify({ id: 99 }),
      "PATCH repos/o/r/pulls/12": ghPr("closed"),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });

  const out = await run(repo.cwd, [
    "pr",
    "close",
    "12",
    "--comment",
    "Superseded by #15",
    "--json",
  ]);
  expect(out.code, out.stdout + out.stderr).toBe(0);
  expect(out.json().data).toMatchObject({
    number: 12,
    state: "closed",
    changed: true,
    commented: true,
  });
  expect(runner.calls.map((c) => `${c.method} ${c.endpoint}`)).toContain(
    "POST repos/o/r/issues/12/comments",
  );
  expect(runner.calls.map((c) => `${c.method} ${c.endpoint}`)).toContain(
    "PATCH repos/o/r/pulls/12",
  );
});

test("Given an open GitLab MR, When workit pr close runs, Then it sends state_event=close and verifies closed state", async () => {
  const repo = makeForgeRepo("gitlab");
  repos.push(repo);
  const runner = replayRunner(
    {
      "GET user": fixture("gitlab/user.json"),
      "GET projects/group%2Fproject": fixture("gitlab/project.json"),
      "GET projects/group%2Fproject/merge_requests/7": seq([glMr("opened"), glMr("closed")]),
      "PUT projects/group%2Fproject/merge_requests/7": glMr("closed"),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });

  const out = await run(repo.cwd, ["pr", "close", "--pr", "7"]);
  expect(out.code, out.stdout + out.stderr).toBe(0);
  expect(out.stdout).toContain("MR !7 is now closed");
  const put = runner.calls.find((c) => c.method === "PUT");
  expect(put?.pairs).toContainEqual(["state_event", "close"]);
});

test("Given an already-closed PR or a merged PR, When workit pr close runs, Then closed is idempotent and merged is refused", async () => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const closedRunner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/pulls/12": ghPr("closed"),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner: closedRunner, sleep: async () => {}, now: () => 0 });
  const already = await run(repo.cwd, ["pr", "close", "12", "--json"]);
  expect(already.code, already.stdout).toBe(0);
  expect(already.json().data).toMatchObject({ state: "closed", changed: false });
  expect(closedRunner.calls.some((c) => c.method === "PATCH")).toBe(false);

  const mergedRunner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/pulls/12": ghPr("closed", true),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner: mergedRunner, sleep: async () => {}, now: () => 0 });
  const merged = await run(repo.cwd, ["pr", "close", "12", "--json"]);
  expect(merged.code).toBe(3);
  expect(merged.json().error).toContain("merged: PR #12 is already merged");
});

test("Given another author's PR, When workit pr close runs without --others-pr, Then it is refused; with --others-pr --reason it closes", async () => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/pulls/12": seq([
        ghPr("open", false, "other"),
        ghPr("open", false, "other"),
        ghPr("closed", false, "other"),
      ]),
      "PATCH repos/o/r/pulls/12": ghPr("closed", false, "other"),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });

  const refused = await run(repo.cwd, ["pr", "close", "12", "--json"]);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("others_pr:");
  expect(runner.calls.some((c) => c.method === "PATCH")).toBe(false);

  const allowed = await run(repo.cwd, [
    "pr",
    "close",
    "12",
    "--others-pr",
    "--reason",
    "user asked to close stale PR",
    "--json",
  ]);
  expect(allowed.code, allowed.stdout).toBe(0);
  expect(allowed.json().data).toMatchObject({ state: "closed", changed: true });
});

test("Given a workspace with pr: false grant or a --comment holding a secret, When workit pr close runs, Then it is refused before calling the forge", async () => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      version: 1,
      workspaces: [
        {
          name: "locked",
          glob: `${repo.cwd}/**`,
          autonomy: { pr: false },
          vcs: { provider: "github", account: "octo" },
        },
      ],
    }),
  );
  const runner = replayRunner(
    {
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });

  const noGrant = await run(repo.cwd, ["pr", "close", "12", "--json"]);
  expect(noGrant.code).toBe(3);
  expect(noGrant.json().error).toContain("grant_required: pr is not granted");
  expect(runner.calls.some((c) => c.method === "PATCH")).toBe(false);

  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
  rmSync(path.join(configHome.configDir, "workspaces.seal.json"), { force: true });
  writeFileSync(
    path.join(repo.cwd, "comment.txt"),
    "Closing; leaked ghp_Q9mK2xL7pW4nR8vT3bY6cZ1dF5hJ0sA2eU4w\n",
  );
  const secret = await run(repo.cwd, [
    "pr",
    "close",
    "12",
    "--comment-file",
    "comment.txt",
    "--json",
  ]);
  expect(secret.code).toBe(3);
  expect(secret.json().error).toContain("secret");
});

test("Given GIT_DIR or GIT_WORK_TREE in the environment, When workit pr close runs, Then it is refused by the grant-gated redirect guard before calling the forge", async () => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const runner = replayRunner({}, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });

  for (const extra of [{ GIT_DIR: "/tmp/other.git" }, { GIT_WORK_TREE: "/tmp/other" }]) {
    const refused = await run(repo.cwd, ["pr", "close", "12", "--json"], extra);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toContain("git_env_redirect");
    expect(runner.calls).toEqual([]);
  }
});

test("Given --comment posts successfully and closePr then fails, When workit pr close runs, Then the error notes the comment was already posted and advises retrying without --comment", async () => {
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/pulls/12": ghPr("open"),
      "POST repos/o/r/issues/12/comments": JSON.stringify({ id: 99 }),
      "PATCH repos/o/r/pulls/12": replyError("HTTP 500: server error"),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });

  const out = await run(repo.cwd, ["pr", "close", "12", "--comment", "Closing now", "--json"]);
  expect(out.code).not.toBe(0);
  expect(out.json().error).toContain("comment was already posted");
  expect(out.json().error).toContain("PR #12 is still open");
  expect(out.json().unblock).toContain("workit pr close --pr 12");
  expect(out.json().unblock).toContain("no --comment");
});
