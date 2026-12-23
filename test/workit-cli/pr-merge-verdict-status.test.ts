import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

// #1133: once the forge reports the PR merged, `pr merge` posts a
// `workit/verdict` commit status on the head the gate read, so an audit
// without this ledger can tell which merges Workit gated and how. Best
// effort: a failed post warns and the merge stands. Forge calls are replayed.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-verdict-status-config-");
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

const run = async (argv: string[], cwd: string, session = "author-1") => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: session },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(judgingTip(io.cwd, argv), io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const GH_STATUS = 'graphql status {"owner":"o","name":"r","number":"12"}';

/** A READY PR whose feature/x commit holds exactly `files`, under `merge: verified`. */
const setup = (
  files: Record<string, string>,
  options: { stayOpen?: boolean; statusReply?: Reply } = {},
) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
  repo.git("rm", "-q", "feature.txt");
  commitFiles(repo, files, ["--amend", "-m", "feature"]);
  const head = repo.subs["{{HEAD}}"];
  let merged = false;
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
    "graphql find": fixture("github/find-pr.json"),
    [GH_STATUS]: () => fixture(merged ? "github/pr-merged.json" : "github/pr-passing.json"),
    "PUT repos/o/r/pulls/12/merge": () => {
      merged = !options.stayOpen;
      return JSON.stringify({ sha: "{{BASE}}", merged: true, message: "merged" });
    },
    ...(options.statusReply ? { [`POST repos/o/r/statuses/${head}`]: options.statusReply } : {}),
  };
  const runner = replayRunner(routes, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { merge: "verified" },
          deleteBranch: false,
        },
      ],
    }),
  );
  return { repo, runner, head };
};

function commitFiles(repo: ForgeRepo, files: Record<string, string>, commit: string[]) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo.cwd, file)), { recursive: true });
    writeFileSync(path.join(repo.cwd, file), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", ...commit);
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
  return repo.subs["{{HEAD}}"];
}

const statusPosts = (calls: readonly Call[]) =>
  calls.filter((call) => call.method === "POST" && /\/statuses\//u.test(call.endpoint));

/** The one status post's endpoint and fields. */
const posted = (calls: readonly Call[]) => {
  const posts = statusPosts(calls);
  expect(posts).toHaveLength(1);
  return { endpoint: posts[0].endpoint, fields: Object.fromEntries(posts[0].pairs) };
};

const DOCS = { "README.md": "# Feature\n\nHow to use it.\n" };
const SMALL = { "src/feature.ts": "export const feature = 1;\n" };
const RISKY = { "src/hooks/guard.ts": "export const guard = true;\n" };

const verdict = async (repo: ForgeRepo, argv: string[], session = "author-1") => {
  const result = await run(["ledger", "verdict", ...argv, "--json"], repo.cwd, session);
  expect(result.code, result.stdout).toBe(0);
  return result.json().data as { id: string; kind: string };
};

test("given an independent verdict on the head, when pr merge lands it, then workit/verdict success is posted on that head naming the verdict, its kind and the lane", async () => {
  const { repo, runner, head } = setup(RISKY);
  const accepted = await verdict(repo, ["verified", "--how", "exercised it"], "reviewer-2");
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  const description = `verdict ${accepted.id} kind=${accepted.kind} result=verified lane=full fresh`;
  expect(posted(runner.calls)).toEqual({
    endpoint: `repos/o/r/statuses/${head}`,
    fields: { state: "success", context: "workit/verdict", description },
  });
  expect(result.json().data.verdictStatus).toEqual({
    context: "workit/verdict",
    description,
    posted: true,
  });
  expect(result.json().warnings).toBeUndefined();
});

test("given the author's own --self verdict under lane self, when merged, then the status marks it self", async () => {
  const { repo, runner } = setup(SMALL);
  const own = await verdict(repo, ["tests-verified", "--self", "--how", "bun test"]);
  expect((await run(["pr", "merge", "--json"], repo.cwd)).code).toBe(0);
  expect(posted(runner.calls).fields.description).toBe(
    `verdict ${own.id} kind=${own.kind} result=tests-verified lane=self fresh self`,
  );
});

test("given a verdict on an older head carried over a docs-only follow-up, when merged, then the status on the new head says carried", async () => {
  const { repo, runner } = setup(RISKY);
  const accepted = await verdict(repo, ["verified", "--how", "exercised it"], "reviewer-2");
  const head = commitFiles(repo, DOCS, ["-m", "follow-up"]);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  expect(posted(runner.calls)).toMatchObject({
    endpoint: `repos/o/r/statuses/${head}`,
    fields: {
      description: `verdict ${accepted.id} kind=${accepted.kind} result=verified lane=full carried`,
    },
  });
});

test("given a docs-only PR (lane none), when merged without a verdict, then the status still posts and reads exempt", async () => {
  const { repo, runner, head } = setup(DOCS);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  expect(posted(runner.calls)).toEqual({
    endpoint: `repos/o/r/statuses/${head}`,
    fields: {
      state: "success",
      context: "workit/verdict",
      description: "verdict none lane=none exempt",
    },
  });
});

test("given the forge refuses the status (no commit status scope), when pr merge lands, then it exits 0 with one warning line and the envelope records why", async () => {
  const denied = replyError("gh: Resource not accessible by personal access token (HTTP 403)");
  const json = setup(DOCS, { statusReply: denied });
  const result = await run(["pr", "merge", "--json"], json.repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  const out = result.json();
  expect(out.data.verdictStatus).toMatchObject({ posted: false, context: "workit/verdict" });
  expect(out.data.verdictStatus.error).toContain("403");
  expect(out.data.recorded).toHaveProperty("id");
  expect(out.warnings).toEqual([
    expect.stringMatching(
      new RegExp(
        `^warning: workit/verdict status not posted on ${json.head.slice(0, 12)} \\(`,
        "u",
      ),
    ),
  ]);

  const human = setup(DOCS, { statusReply: denied });
  const printed = await run(["pr", "merge"], human.repo.cwd);
  expect(printed.code).toBe(0);
  expect(printed.stdout.split("\n")[0]).toMatch(/^merged PR #12/u);
  expect(printed.stdout.split("\n").filter((line) => line.startsWith("warning:"))).toHaveLength(1);
});

test("given the gate refuses (no verdict for a lane-self change), when pr merge runs, then no status is posted", async () => {
  const { repo, runner } = setup(SMALL);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().data).toMatchObject({ reason: "needs_verdict" });
  expect(statusPosts(runner.calls)).toEqual([]);
});

test("given the forge accepts the merge but the PR stays open, when pr merge fails as not merged, then no status is posted", async () => {
  const { repo, runner } = setup(DOCS, { stayOpen: true });
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(1);
  expect(statusPosts(runner.calls)).toEqual([]);
});
