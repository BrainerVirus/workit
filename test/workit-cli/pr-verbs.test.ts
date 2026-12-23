import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { TaskStore } from "@/packages/workit-core/src/core";
import { configDir as workitConfigDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import { readLedger } from "@/packages/workit-core/src/ledger";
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

// S11 `workit pr create|merge` and `verify-delivery pr|merged|released` over
// recorded GitHub/GitLab API shapes (fake gh/glab), on a checkout whose
// feature/x is pushed to a local bare remote and whose push URL is the forge.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-config-");
  configDir = configHome.configDir;
});
afterAll(() => {
  configHome.restore();
});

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

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

const workspace = (repo: ForgeRepo, entry: Record<string, unknown>) =>
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      // `verification: self`, the pre-#333 default, keeps the non-author merge
      // gate these tests pin; pr-merge-lanes.test.ts covers proportional.
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          verification: "self",
          deleteBranch: false,
          ...entry,
        },
      ],
    }),
  );

const setup = (kind: "github" | "gitlab", routes: Record<string, Reply>) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo(kind);
  repos.push(repo);
  const runner = replayRunner(routes, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  return { repo, runner };
};

const writes = (calls: readonly Call[]) =>
  calls.filter(
    (call) => call.method !== "GET" && call.method !== "CLI" && call.endpoint !== "graphql",
  );

const GH_STATUS = 'graphql status {"owner":"o","name":"r","number":"12"}';
const githubBase = (): Record<string, Reply> => ({
  "GET user": fixture("github/user.json"),
  "GET repos/o/r": fixture("github/repo.json"),
  "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
  "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
  "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
});

const GL = "projects/group%2Fproject";
const GL_FIND = `GET ${GL}/merge_requests?source_branch=feature%2Fx&order_by=created_at&sort=desc&per_page=20`;
const gitlabBase = (): Record<string, Reply> => ({
  "GET user": fixture("gitlab/user.json"),
  [`GET ${GL}`]: fixture("gitlab/project.json"),
  [`GET ${GL}/repository/branches/main`]: fixture("gitlab/branch-main.json"),
  [`GET ${GL}/merge_requests/12/discussions?per_page=100&page=1`]: "[]",
});
const gitlabMr = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    ...JSON.parse(fixture("gitlab/mr-failing-thread.json")),
    detailed_merge_status: "mergeable",
    head_pipeline: null,
    ...overrides,
  });

// ---------------------------------------------------------------------------
// pr create

test("pr create: a forge refusal (HTTP 422) surfaces the reason from the response body (M7)", async () => {
  const { repo } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": {
      status: 1,
      stdout: JSON.stringify({
        message: "Validation Failed",
        errors: [
          {
            resource: "PullRequest",
            code: "custom",
            message: "No commits between main and feature/x",
          },
        ],
      }),
      stderr: "gh: Validation Failed (HTTP 422)\n",
      timedOut: false,
      missing: false,
    },
  });
  const result = await run(
    ["pr", "create", "--base", "main", "--title", "feat: x", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json().error).toContain(
    "refused by the forge: Validation Failed; No commits between main and feature/x (Validation Failed (HTTP 422))",
  );
});

test("pr create: a 5xx on every create call, with no PR found after it, is unavailable (exit 5) and says a rerun is safe", async () => {
  const { repo } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": replyError(
      "gh: HTTP 502: Bad Gateway (https://api.github.com/repos/o/r/pulls)",
    ),
  });
  const result = await run(
    ["pr", "create", "--base", "main", "--title", "feat: x", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(5);
  expect(result.json().error).toContain("answered with HTTP 502; a lookup found no open pull");
  expect(result.json().unblock).toContain("reuses an open pull request, so none is opened twice");
});

test("pr create (GitHub): given the pushed branch, then the PR is opened with that head, verified and recorded", async () => {
  const { repo, runner } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": JSON.stringify({
      number: 13,
      html_url: "https://github.com/o/r/pull/13",
      state: "open",
      head: { ref: "feature/x", sha: "{{HEAD}}" },
    }),
  });
  const result = await run(
    ["pr", "create", "--base", "main", "--title", "feat: x", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    number: 13,
    branch: "feature/x",
    base: "main",
    head: repo.head,
    created: true,
    draft: false,
  });
  const [post] = writes(runner.calls);
  expect(post).toMatchObject({
    method: "POST",
    endpoint: "repos/o/r/pulls",
    vars: { title: "feat: x", head: "feature/x", base: "main", body: "Why: y", draft: "false" },
  });
  // S13 resolves --pr through this observed row.
  expect(rows(repo.cwd, "pr.created")).toEqual([
    expect.objectContaining({
      observer: "workit_cli",
      pr: 13,
      branch: "feature/x",
      head: repo.head,
      title: "feat: x",
    }),
  ]);
  const check = await run(["ledger", "check", "--pr", "13", "--json"], repo.cwd);
  expect(check.json().data.branch).toBe("feature/x");
  // No workspace: the default endpoint (commit) stops after the review.
  expect(result.json().data.next).toBe(
    "a non-author verifies the head (workit-review); the endpoint is commit, so stop here; review comes when the user asks",
  );
});

test("pr create: given an endpoint of merged without the merge grant, then next names the review and the effective endpoint (green)", async () => {
  const { repo } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": JSON.stringify({
      number: 13,
      html_url: "https://github.com/o/r/pull/13",
      state: "open",
      head: { ref: "feature/x", sha: "{{HEAD}}" },
    }),
  });
  workspace(repo, {
    vcs: { provider: "github", account: "octo" },
    autonomy: { merge: false },
    defaultEndpoint: "merged",
  });
  const args = ["pr", "create", "--base", "main", "--title", "feat: x", "--body", "Why: y"];
  const json = await run([...args, "--json"], repo.cwd);
  expect(json.code, json.stdout).toBe(0);
  expect(json.json().data.next).toBe(
    "a non-author verifies the head (workit-review); the endpoint is green, so babysit it to merge-ready, never merging",
  );
  const human = await run(args, repo.cwd);
  expect(human.stdout.trimEnd().split("\n").at(-1)).toBe(
    "next: a non-author verifies the head (workit-review); the endpoint is green, so babysit it to merge-ready, never merging",
  );
});

// Two release lines; the workspace default (develop) belongs to `next`, but
// feature/x is cut from main, so its PR must target main.
const TWO_TRACKS = {
  stable: {
    strategy: "gitflow",
    productionBranch: "stable-prod",
    integrationBranch: "main",
    naming: { feature: "feature/{name}", release: "release/{version}", hotfix: "hotfix/{name}" },
    baseBranch: "main",
    mergeBackBranches: [],
    pullRequestTarget: "main",
    tagNamespace: "",
    versionSource: { kind: "git-tag" },
    requiredChecks: [],
  },
  next: {
    strategy: "gitflow",
    productionBranch: "next-prod",
    integrationBranch: "develop",
    naming: { feature: "feature/{name}", release: "release/{version}", hotfix: "hotfix/{name}" },
    baseBranch: "develop",
    mergeBackBranches: [],
    pullRequestTarget: "develop",
    tagNamespace: "next/",
    versionSource: { kind: "git-tag" },
    requiredChecks: [],
  },
};

test("pr create: given release tracks and no --base, then the PR targets the track the branch derives from, not the workspace default", async () => {
  const { repo, runner } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": JSON.stringify({
      number: 13,
      html_url: "https://github.com/o/r/pull/13",
      state: "open",
      head: { ref: "feature/x", sha: "{{HEAD}}" },
    }),
  });
  workspace(repo, {
    vcs: { provider: "github", account: "octo", defaultTargetBranch: "develop" },
    releaseTracks: TWO_TRACKS,
  });
  // feature/x was made with `git switch -c` on main: the HEAD reflog says so.
  const result = await run(["pr", "create", "--title", "feat: x", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    base: "main",
    releaseTrack: { name: "stable", source: "checkout" },
  });
  expect(writes(runner.calls)[0]).toMatchObject({ vars: { base: "main" } });
});

test("pr create: an open PR for the branch is reused (created:false) and nothing is posted", async () => {
  const { repo, runner } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-pr.json"),
  });
  const result = await run(["pr", "create", "--base", "main", "--fill", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ number: 12, created: false, head: repo.head });
  expect(writes(runner.calls)).toEqual([]);
});

test("pr create: a local commit that is not pushed is blocked with workit git push, before any forge write", async () => {
  const { repo, runner } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
  });
  writeFileSync(path.join(repo.cwd, "more.txt"), "more\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "feat: more");
  const result = await run(
    ["pr", "create", "--base", "main", "--title", "feat: x", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({ code: "blocked", unblock: "workit git push" });
  expect(result.json().error).toContain("not_pushed");
  expect(writes(runner.calls)).toEqual([]);
});

test("pr create: a forge head that never matches the bound SHA fails as head_unverified", async () => {
  const { repo } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": JSON.stringify({
      number: 13,
      html_url: "https://github.com/o/r/pull/13",
      state: "open",
      head: { ref: "feature/x", sha: "{{BASE}}" },
    }),
  });
  const result = await run(
    ["pr", "create", "--base", "main", "--title", "feat: x", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(1);
  expect(result.json().error).toContain("head_unverified");
  expect(rows(repo.cwd, "pr.created")).toEqual([]);
});

test("pr create (GitLab): --draft --fill opens a Draft MR from the commit subject", async () => {
  const { repo, runner } = setup("gitlab", {
    ...gitlabBase(),
    [GL_FIND]: "[]",
    [`POST ${GL}/merge_requests`]: JSON.stringify({
      iid: 13,
      web_url: "https://gitlab.com/group/project/-/merge_requests/13",
      state: "opened",
      source_branch: "feature/x",
      sha: "{{HEAD}}",
    }),
  });
  const result = await run(
    ["pr", "create", "--base", "main", "--fill", "--draft", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ number: 13, created: true, draft: true });
  expect(writes(runner.calls)[0]).toMatchObject({
    endpoint: `${GL}/merge_requests`,
    vars: { source_branch: "feature/x", target_branch: "main", title: "Draft: feature" },
  });
});

test("pr create: usage errors exit 2", async () => {
  const { repo } = setup("github", githubBase());
  expect((await run(["pr", "create"], repo.cwd)).code).toBe(2);
  expect(
    (await run(["pr", "create", "--title", "t", "--body", "a", "--body-file", "f"], repo.cwd)).code,
  ).toBe(2);
  expect(
    (await run(["pr", "create", "--fill", "--body-file", "/nope/missing"], repo.cwd)).code,
  ).toBe(2);
  expect((await run(["pr", "merge", "--method", "octopus"], repo.cwd)).code).toBe(2);
  expect((await run(["pr", "frobnicate"], repo.cwd)).code).toBe(2);
});

// ---------------------------------------------------------------------------
// pr merge

// Merging needs an explicit grant (D4: the default ceiling stops at verified, ready).
const grantMerge = (
  repo: ForgeRepo,
  provider: "github" | "gitlab" = "github",
  vcs: Record<string, unknown> = {},
) =>
  workspace(repo, { vcs: { provider, account: "octo", ...vcs }, autonomy: { merge: "verified" } });

const mergeRoutes = (
  status: string,
  merge: Reply = JSON.stringify({ sha: "{{BASE}}", merged: true, message: "merged" }),
): Record<string, Reply> => {
  let merged = false;
  return {
    ...githubBase(),
    "graphql find": fixture("github/find-pr.json"),
    [GH_STATUS]: () => fixture(merged ? "github/pr-merged.json" : status),
    "PUT repos/o/r/pulls/12/merge": (call) => {
      const reply = typeof merge === "function" ? merge(call) : merge;
      merged = typeof reply === "string";
      return reply;
    },
  };
};

const verdict = async (repo: ForgeRepo, session = "reviewer-2") => {
  const recorded = await run(
    ["ledger", "verdict", "verified", "--how", "exercised the CLI"],
    repo.cwd,
    session,
  );
  expect(recorded.code).toBe(0);
};

test("pr merge: given a workspace without the merge grant, then grant_required names the grant and the exact command", async () => {
  const { repo } = setup("github", {
    ...mergeRoutes("github/pr-passing.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
  });
  workspace(repo, { vcs: { provider: "github", account: "octo" }, autonomy: { merge: false } });
  await verdict(repo);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({
    ok: false,
    code: "blocked",
    error: 'grant_required: merge is not granted for workspace "w"',
    data: { reason: "grant_required" },
  });
  expect(result.json().unblock).toContain("workit grant set w merge=verified");
});

test("pr merge: grants written to a redirected config dir (WORKIT_CONFIG_DIR=./x) are ignored and merge is denied", async () => {
  const { repo, runner } = setup("github", {
    ...mergeRoutes("github/pr-passing.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
  });
  // The real user config has no merge grant; an agent writes one elsewhere
  // and points the config override at it.
  workspace(repo, { vcs: { provider: "github", account: "octo" } });
  // Outside the checkout so the verdict stays on a clean tree.
  const forged = path.join(configHome.home, "x");
  mkdirSync(forged, { recursive: true });
  for (const name of ["workspaces.json", "config.json"])
    writeFileSync(path.join(forged, name), readFileSync(path.join(configDir, name), "utf8"));
  const forgedEntry = JSON.parse(readFileSync(path.join(forged, "workspaces.json"), "utf8"));
  forgedEntry.workspaces[0].autonomy = { merge: true };
  writeFileSync(path.join(forged, "workspaces.json"), JSON.stringify(forgedEntry));
  await verdict(repo);
  const saved = process.env.WORKIT_CONFIG;
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = forged;
  try {
    const result = await run(["pr", "merge", "--json"], repo.cwd);
    expect(result.code).toBe(3);
    expect(result.json()).toMatchObject({ code: "blocked", data: { reason: "grant_required" } });
    expect(result.json().error).toContain("grants are read only from");
    expect(writes(runner.calls)).toEqual([]);
  } finally {
    delete process.env.WORKIT_CONFIG_DIR;
    process.env.WORKIT_CONFIG = saved;
  }
});

test("pr merge: HOME=<fake> with a forged grants file does not grant merge", async () => {
  const { repo, runner } = setup("github", {
    ...mergeRoutes("github/pr-passing.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
  });
  workspace(repo, { vcs: { provider: "github", account: "octo" } });
  // The agent fakes a home whose Workit config dir grants merge, and points
  // both HOME and the config override at it. The forgery sits where the
  // resolver looks for that home on this OS (%APPDATA%-style on Windows).
  const fake = path.join(configHome.home, "fake-home");
  const forged = workitConfigDir({ HOME: fake });
  expect(forged.startsWith(fake + path.sep)).toBe(true);
  mkdirSync(forged, { recursive: true });
  for (const name of ["workspaces.json", "config.json"])
    writeFileSync(path.join(forged, name), readFileSync(path.join(configDir, name), "utf8"));
  const forgedEntry = JSON.parse(readFileSync(path.join(forged, "workspaces.json"), "utf8"));
  forgedEntry.workspaces[0].autonomy = { merge: true };
  writeFileSync(path.join(forged, "workspaces.json"), JSON.stringify(forgedEntry));
  await verdict(repo);
  const saved = { HOME: process.env.HOME, CONFIG: process.env.WORKIT_CONFIG };
  process.env.HOME = fake;
  process.env.WORKIT_CONFIG = forged;
  try {
    const result = await run(["pr", "merge", "--json"], repo.cwd);
    expect(result.code).toBe(3);
    expect(result.json()).toMatchObject({ code: "blocked", data: { reason: "grant_required" } });
    expect(writes(runner.calls)).toEqual([]);
  } finally {
    process.env.HOME = saved.HOME;
    process.env.WORKIT_CONFIG = saved.CONFIG;
  }
});

test("pr merge: a PR that is not READY is refused with its next action", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-failing-thread.json"));
  grantMerge(repo);
  await verdict(repo);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({ data: { reason: "not_ready", next: "RESOLVE_THREADS" } });
  expect(writes(runner.calls)).toEqual([]);
});

test("pr merge: given READY but no accepted verdict, then NEEDS_VERDICT; the author's own verdict does not count", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMerge(repo);
  const none = await run(["pr", "merge", "--json"], repo.cwd);
  expect(none.code).toBe(3);
  expect(none.json().error).toContain("NEEDS_VERDICT");
  expect(none.json()).toMatchObject({ data: { reason: "needs_verdict" } });
  expect(none.json().unblock).toContain("workit ledger verdict verified");
  // merge: "verified" never offers the bypass.
  expect(none.json().unblock).not.toContain("--unverified");
  // A self verdict is recorded but never accepted.
  expect(
    (await run(["ledger", "verdict", "verified", "--how", "x", "--self"], repo.cwd)).code,
  ).toBe(0);
  const self = await run(["pr", "merge", "--json"], repo.cwd);
  expect(self.json().error).toContain("NEEDS_VERDICT");
  expect(writes(runner.calls)).toEqual([]);
});

test("pr merge: given a reviewer's failed verdict on an earlier head, when the same reviewer verifies the PR head, then merge: verified merges", async () => {
  const { repo } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMerge(repo);
  repo.git("reset", "-q", "--hard", "HEAD~1");
  writeFileSync(path.join(repo.cwd, "feature.txt"), "draft\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "feature draft");
  const failed = await run(["ledger", "verdict", "failed", "--how", "bug"], repo.cwd, "reviewer-2");
  expect(failed.code).toBe(0);
  repo.git("reset", "-q", "--hard", repo.head);
  await verdict(repo, "reviewer-2");
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    head: repo.head,
    verdict: { required: true, accepted: true },
  });
});

test("pr merge: READY + accepted verdict merges with the head SHA guard and records pr.merged", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMerge(repo);
  const bound = new TaskStore(repo.cwd).implicitTask({
    provenance: {
      kind: "agent_reported",
      host: "workit_cli",
      session: { kind: "host", host: "workit_cli", handle: "cli" },
      workerId: null,
    },
    create: true,
  });
  if (!bound.ok || !bound.data) throw new Error("no implicit task");
  const taskId = bound.data.task.id;
  await verdict(repo);
  const result = await run(
    ["pr", "merge", "--method", "squash", "--keep-branch", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    number: 12,
    branch: "feature/x",
    head: repo.head,
    method: "squash",
    mergeSha: repo.base,
    verdict: { required: true, accepted: true },
    grant: { source: "autonomy" },
    deletedBranch: false,
  });
  expect(writes(runner.calls)).toEqual([
    expect.objectContaining({
      method: "PUT",
      endpoint: "repos/o/r/pulls/12/merge",
      vars: { sha: repo.head, merge_method: "squash" },
    }),
    expect.objectContaining({
      method: "POST",
      endpoint: `repos/o/r/statuses/${repo.head}`,
      vars: expect.objectContaining({ state: "success", context: "workit/verdict" }),
    }),
  ]);
  expect(rows(repo.cwd, "pr.merged")).toEqual([
    expect.objectContaining({
      observer: "workit_cli",
      pr: 12,
      head: repo.head,
      mergeSha: repo.base,
    }),
  ]);
  // verify-delivery merged: the forge says merged and the recorded merge commit is on the base.
  repo.git("push", "-q", path.join(repo.root, "remote.git"), `${repo.base}:refs/heads/main`);
  const verified = await run(["verify-delivery", "merged", "--pr", "12", "--json"], repo.cwd);
  expect(verified.code).toBe(0);
  expect(verified.json().data.observations).toEqual([
    expect.objectContaining({ kind: "pr_state", observed: "merged", ok: true }),
    expect.objectContaining({ kind: "merge_on_base", expected: repo.base, ok: true }),
  ]); // delivery verified: the branch's task closes at once (#322).
  const task = new TaskStore(repo.cwd).readTask(taskId);
  expect(task.ok && task.data.status).toBe("closed");
});

test("pr merge: a PR landing on a track's production branch reports the merge-back branches", async () => {
  const { repo } = setup("github", mergeRoutes("github/pr-passing.json"));
  workspace(repo, {
    vcs: { provider: "github", account: "octo" },
    autonomy: { merge: "verified" },
    releaseTracks: {
      ...TWO_TRACKS,
      stable: {
        ...TWO_TRACKS.stable,
        productionBranch: "main",
        integrationBranch: "develop-s",
        baseBranch: "develop-s",
        pullRequestTarget: "develop-s",
        mergeBackBranches: ["develop-s"],
      },
    },
  });
  await verdict(repo);
  // The owner of the merged-into branch decides, not a session's track choice.
  const previous = process.env.WORKIT_RELEASE_TRACK;
  process.env.WORKIT_RELEASE_TRACK = "next";
  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run(["pr", "merge", "--json"], repo.cwd);
  } finally {
    if (previous === undefined) delete process.env.WORKIT_RELEASE_TRACK;
    else process.env.WORKIT_RELEASE_TRACK = previous;
  }
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    base: "main",
    mergeBack: ["develop-s"],
    mergeBackTrack: "stable",
  });
});

test("pr merge: given the remote head advanced after the gates, then the forge's SHA guard refuses (blocked, head_moved)", async () => {
  const { repo } = setup(
    "github",
    mergeRoutes(
      "github/pr-passing.json",
      replyError("gh: Head branch was modified. Review and try the merge again. (HTTP 409)"),
    ),
  );
  grantMerge(repo);
  await verdict(repo);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("head_moved");
  expect(rows(repo.cwd, "pr.merged")).toEqual([]);
});

test("pr merge: a PR head that is not the verified local head is refused before merging", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMerge(repo);
  await verdict(repo);
  // The local branch moved on (the verdict was for the old head, which the PR still shows).
  writeFileSync(path.join(repo.cwd, "later.txt"), "later\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "feat: later");
  const result = await run(["pr", "merge", "--pr", "12", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({ data: { reason: "head_mismatch" } });
  expect(writes(runner.calls)).toEqual([]);
});

// `merge: true` still needs a verdict; only an explicit, recorded
// `--unverified --reason` bypasses it. `merge: "verified"` never does.
const grantMergeTrue = (repo: ForgeRepo) =>
  workspace(repo, { vcs: { provider: "github", account: "octo" }, autonomy: { merge: true } });

test("pr merge: given merge: true and no verdict, then NEEDS_VERDICT names the verifier and the --unverified bypass", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMergeTrue(repo);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("NEEDS_VERDICT");
  expect(result.json()).toMatchObject({ data: { reason: "needs_verdict" } });
  expect(result.json().unblock).toContain("workit ledger verdict verified");
  expect(result.json().unblock).toContain('workit pr merge --unverified --reason "<why>"');
  expect(writes(runner.calls)).toEqual([]);
  expect(rows(repo.cwd, "merge.unverified")).toEqual([]);
});

test("pr merge: given merge: true, when --unverified --reason is passed, then it merges and the ledger records who bypassed which head and why", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMergeTrue(repo);
  const result = await run(
    ["pr", "merge", "--unverified", "--reason", "user asked: hotfix before the demo", "--json"],
    repo.cwd,
  );
  expect(result.code, result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    verdict: { required: false, accepted: false, verdictId: null },
    unverified: { reason: "user asked: hotfix before the demo" },
    grant: { source: "autonomy" },
  });
  // #1133: the workit/verdict status names the bypass, so an audit tells it from a verified merge.
  expect(writes(runner.calls)).toEqual([
    expect.objectContaining({ method: "PUT", endpoint: "repos/o/r/pulls/12/merge" }),
    expect.objectContaining({
      method: "POST",
      endpoint: `repos/o/r/statuses/${repo.head}`,
      pairs: [
        ["state", "success"],
        ["context", "workit/verdict"],
        ["description", "verdict none lane=self unverified"],
      ],
    }),
  ]);
  expect(runner.calls.at(-1)?.token).toBe("gho_token_for_octo_0000000000000000");
  expect(result.stdout).not.toContain("gho_token_for_octo");
  const [bypass] = rows(repo.cwd, "merge.unverified");
  expect(bypass).toMatchObject({
    observer: "workit_cli",
    actor: { session: "author-1" },
    branch: "feature/x",
    head: repo.head,
    pr: 12,
    reason: "user asked: hotfix before the demo",
  });
  expect(result.json().data.unverified.recorded).toBe(String(bypass.id));
  expect(rows(repo.cwd, "pr.merged")).toEqual([
    expect.objectContaining({ pr: 12, verdictId: null, unverified: String(bypass.id) }),
  ]);
  const human = await run(["ledger", "list", "--type", "merge.unverified"], repo.cwd);
  expect(human.stdout).toContain("unverified merge requested");
});

test("pr merge: --unverified without --reason (or --reason alone) is a usage error and nothing is called", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMergeTrue(repo);
  const bare = await run(["pr", "merge", "--unverified", "--json"], repo.cwd);
  expect(bare.code).toBe(2);
  expect(bare.stderr + bare.stdout).toContain("--unverified needs --reason");
  expect((await run(["pr", "merge", "--reason", "why", "--json"], repo.cwd)).code).toBe(2);
  const long = await run(["pr", "merge", "--unverified", "--reason", "x".repeat(501)], repo.cwd);
  expect(long.code).toBe(2);
  expect(long.stderr + long.stdout).toContain("--reason is capped at 500 characters");
  expect(runner.calls).toEqual([]);
  expect(rows(repo.cwd, "merge.unverified")).toEqual([]);
});

test('pr merge: given merge: "verified", then --unverified is refused, naming why, and nothing merges', async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMerge(repo);
  const result = await run(
    ["pr", "merge", "--unverified", "--reason", "user asked", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({ data: { reason: "unverified_refused" } });
  expect(result.json().error).toContain(
    'grants merge: "verified", which never merges without an accepted independent verdict',
  );
  expect(writes(runner.calls)).toEqual([]);
  expect(rows(repo.cwd, "merge.unverified")).toEqual([]);
});

test("pr merge: given merge: true and a current independent failed verdict, then --unverified is refused (failed_verdict) and nothing merges", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMergeTrue(repo);
  expect(
    (await run(["ledger", "verdict", "failed", "--how", "broke login"], repo.cwd, "reviewer-2"))
      .code,
  ).toBe(0);
  const result = await run(
    ["pr", "merge", "--unverified", "--reason", "user asked", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({ data: { reason: "failed_verdict" } });
  expect(result.json().error).toContain("--unverified never merges over a rejection");
  expect(result.json().unblock).toMatch(/workit ledger void --cwd \S+/u);
  expect(writes(runner.calls)).toEqual([]);
  expect(rows(repo.cwd, "merge.unverified")).toEqual([]);
});

test("pr merge: an independent type-check-only verdict never satisfies the merge gate", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMerge(repo);
  expect(
    (await run(["ledger", "verdict", "type-check-only", "--how", "tsc"], repo.cwd, "reviewer-2"))
      .code,
  ).toBe(0);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("NEEDS_VERDICT");
  expect(result.json().error).toContain("type_check_only");
  expect(writes(runner.calls)).toEqual([]);
});

test("pr merge: given merge: true and an accepted independent verdict, then it merges without a bypass row", async () => {
  const { repo, runner } = setup("github", mergeRoutes("github/pr-passing.json"));
  grantMergeTrue(repo);
  await verdict(repo);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code, result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    verdict: { required: true, accepted: true },
    unverified: null,
  });
  expect(writes(runner.calls).map((call) => call.endpoint)).toEqual([
    "repos/o/r/pulls/12/merge",
    `repos/o/r/statuses/${repo.head}`,
  ]);
  expect(rows(repo.cwd, "merge.unverified")).toEqual([]);
});

test("pr merge (GitLab): READY MR merges with sha= and squash; rebase is not a GitLab request option", async () => {
  let merged = false;
  const { repo, runner } = setup("gitlab", {
    ...gitlabBase(),
    [GL_FIND]: fixture("gitlab/find-mr.json"),
    [`GET ${GL}/merge_requests/12`]: () => gitlabMr(merged ? { state: "merged" } : {}),
    [`PUT ${GL}/merge_requests/12/merge`]: () => {
      merged = true;
      return gitlabMr({ state: "merged", squash_commit_sha: "{{BASE}}" });
    },
  });
  grantMerge(repo, "gitlab");
  await verdict(repo);
  const rebase = await run(["pr", "merge", "--method", "rebase", "--json"], repo.cwd);
  expect(rebase.code).toBe(2);
  const result = await run(["pr", "merge", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({ number: 12, mergeSha: repo.base, head: repo.head });
  expect(writes(runner.calls).at(-1)).toMatchObject({
    method: "PUT",
    endpoint: `${GL}/merge_requests/12/merge`,
    vars: { sha: repo.head, squash: "true" },
  });
  // #1133: GitLab gets no workit/verdict status (it would add an external pipeline job).
  expect(runner.calls.filter((call) => call.endpoint.includes("/statuses"))).toEqual([]);
  expect(result.json().data.verdictStatus).toBeNull();
  expect(result.json().warnings).toBeUndefined();
});

test("pr merge --delete-branch: a develop -> main release PR under gitflow is refused before merging (develop is protected)", async () => {
  const release = fixture("github/pr-passing.json").replaceAll(
    '"headRefName": "feature/x"',
    '"headRefName": "develop"',
  );
  const { repo, runner } = setup("github", {
    ...githubBase(),
    [GH_STATUS]: release,
    "PUT repos/o/r/pulls/12/merge": "{}",
  });
  grantMerge(repo);
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "gitflow" } }),
  );
  const result = await run(["pr", "merge", "--pr", "12", "--delete-branch", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({ data: { reason: "protected_branch" } });
  expect(result.json().error).toContain("would delete develop");
  expect(result.json().unblock).toContain("without --delete-branch");
  expect(writes(runner.calls)).toEqual([]);
});

test("pr merge --delete-branch: a fork PR whose head branch is named like the base is refused (the base is never deleted)", async () => {
  const forkRelease = fixture("github/pr-passing.json")
    .replaceAll('"headRefName": "feature/x"', '"headRefName": "Release"')
    .replaceAll('"baseRefName": "main"', '"baseRefName": "release"');
  const { repo, runner } = setup("github", {
    ...githubBase(),
    "GET repos/o/r/branches/release": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/release": fixture("github/rules-main.json"),
    [GH_STATUS]: forkRelease,
    "PUT repos/o/r/pulls/12/merge": "{}",
  });
  grantMerge(repo);
  const result = await run(["pr", "merge", "--pr", "12", "--delete-branch", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("is the PR base");
  expect(writes(runner.calls)).toEqual([]);
});

test("pr merge --delete-branch (GitLab): a fast-forward promotion from the default target is refused, case-insensitively", async () => {
  const { repo, runner } = setup("gitlab", {
    ...gitlabBase(),
    [`GET ${GL}/merge_requests/12`]: gitlabMr({ source_branch: "Staging", target_branch: "main" }),
    [`PUT ${GL}/merge_requests/12/merge`]: "{}",
  });
  grantMerge(repo, "gitlab", { defaultTargetBranch: "staging" });
  const result = await run(["pr", "merge", "--pr", "12", "--delete-branch", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("is the default target branch");
  expect(writes(runner.calls)).toEqual([]);
});

// ---------------------------------------------------------------------------
// verify-delivery pr / released

test("verify-delivery pr: the PR head must be the local head", async () => {
  const { repo } = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-pr.json"),
    [GH_STATUS]: fixture("github/pr-passing.json"),
  });
  const ok = await run(["verify-delivery", "pr", "--json"], repo.cwd);
  expect(ok.code).toBe(0);
  expect(ok.json().data).toMatchObject({ expect: "pr", pr: 12, delivered: true });
  writeFileSync(path.join(repo.cwd, "later.txt"), "later\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "feat: later");
  const behind = await run(["verify-delivery", "--expect", "pr", "--pr", "12", "--json"], repo.cwd);
  expect(behind.code).toBe(1);
  expect(behind.json().data.observations[1]).toMatchObject({ kind: "pr_head", ok: false });
});

test("verify-delivery released: the tag must be on the remote and the npm version published at its commit", async () => {
  const { repo } = setup("github", githubBase());
  repo.git("tag", "v1.2.3", repo.head);
  repo.git("push", "-q", path.join(repo.root, "remote.git"), "v1.2.3");
  const npmCalls: string[][] = [];
  forgeDeps.npm = (args) => {
    npmCalls.push([...args]);
    return args[1] === "@scope/pkg@1.2.3"
      ? { status: 0, stdout: JSON.stringify({ version: "1.2.3", gitHead: repo.head }), stderr: "" }
      : { status: 1, stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found" };
  };
  const ok = await run(
    ["verify-delivery", "release", "--tag", "v1.2.3", "--package", "@scope/pkg", "--json"],
    repo.cwd,
  );
  expect(ok.code).toBe(0);
  expect(
    ok
      .json()
      .data.observations.map((entry: { kind: string; ok: boolean }) => [entry.kind, entry.ok]),
  ).toEqual([
    ["tag", true],
    ["npm_version", true],
    ["npm_git_head", true],
  ]);
  expect(npmCalls[0]).toEqual(["view", "@scope/pkg@1.2.3", "version", "gitHead", "--json"]);
  const missing = await run(
    ["verify-delivery", "--tag", "v9.9.9", "--package", "@scope/pkg", "--json"],
    repo.cwd,
  );
  expect(missing.code).toBe(1);
  expect(missing.json().data.observations.map((entry: { ok: boolean }) => entry.ok)).toEqual([
    false,
    false,
  ]);
});

test("verify-delivery released: --sha without --tag must match the published gitHead; no gitHead is unverified, never delivered", async () => {
  const { repo } = setup("github", githubBase());
  let view: Record<string, unknown> = { version: "1.2.3", gitHead: repo.head };
  forgeDeps.npm = () => ({ status: 0, stdout: JSON.stringify(view), stderr: "" });
  const argv = [
    "verify-delivery",
    "release",
    "--package",
    "pkg@1.2.3",
    "--sha",
    repo.head,
    "--json",
  ];
  expect((await run(argv, repo.cwd)).code).toBe(0);
  view = { version: "1.2.3", gitHead: repo.base };
  const other = await run(argv, repo.cwd);
  expect(other.code).toBe(1);
  expect(other.json().data.observations[1]).toMatchObject({ kind: "npm_git_head", ok: false });
  view = { version: "1.2.3" };
  const unverified = await run(argv, repo.cwd);
  expect(unverified.code).toBe(1);
  expect(unverified.json().data).toMatchObject({ delivered: false });
  expect(unverified.json().error).toContain(
    "unverified: pkg@1.2.3 was published without a gitHead",
  );
});

test("verify-delivery released: package specs that are not an npm name and semver are refused before npm runs", async () => {
  const { repo } = setup("github", githubBase());
  let called = 0;
  forgeDeps.npm = () => {
    called += 1;
    return { status: 0, stdout: "{}", stderr: "" };
  };
  for (const spec of [
    "pkg;calc@1.0.0",
    "pkg@1.0.0&calc",
    "@scope/p@1.0.0|x",
    "pkg@1.0.0 --registry=http://evil",
    'pkg@"1.0.0"',
    "pkg@^1.0.0",
    "pkg@%PATH%",
  ]) {
    const result = await run(["verify-delivery", "--package", spec, "--json"], repo.cwd);
    expect(result.code, spec).toBe(2);
  }
  expect((await run(["verify-delivery", "--tag", "v1&calc", "--json"], repo.cwd)).code).toBe(2);
  expect(called).toBe(0);
});

// ---------------------------------------------------------------------------
// PR title vs the repo's commitlint rules

const CONVENTIONAL = { extends: ["@commitlint/config-conventional"] };
const lintRepo = (config?: { name: string; body: string }) => {
  // Past the title check, the forge refuses the create (so a pass is not a refusal by commitlint).
  const made = setup("github", {
    ...githubBase(),
    "graphql find": fixture("github/find-none.json"),
    "POST repos/o/r/pulls": {
      status: 1,
      stdout: JSON.stringify({ message: "Validation Failed" }),
      stderr: "gh: Validation Failed (HTTP 422)\n",
      timedOut: false,
      missing: false,
    },
  });
  if (config) writeFileSync(path.join(made.repo.cwd, config.name), config.body);
  return made;
};
const titled = (repo: ForgeRepo, title: string, ...more: string[]) =>
  run(["pr", "create", "--base", "main", "--title", title, ...more, "--json"], repo.cwd);
const refused = (result: { stdout: string; stderr: string }) =>
  result.stdout.includes('"invalid_input"') && /commitlint/.test(result.stdout);
const json = (body: unknown) => ({ name: ".commitlintrc.json", body: JSON.stringify(body) });

test("pr create: a title that fits 100 with the squash suffix reserved passes and one more character is refused naming the rule and length, before any forge call", async () => {
  const { repo, runner } = lintRepo(json(CONVENTIONAL));
  const fits = `feat(x): ${"a".repeat(83)}`;
  expect(`${fits} (#9999)`).toHaveLength(100);
  expect(refused(await titled(repo, fits))).toBe(false);
  const callsAfterPass = runner.calls.length;
  const over = await titled(repo, `${fits}a`);
  expect(refused(over)).toBe(true);
  expect(over.stdout).toContain("93 characters, over the 92 allowed");
  expect(over.stdout).toContain("header-max-length");
  expect(runner.calls).toHaveLength(callsAfterPass);
});

test("Given a JS/TS commitlint config extending config-conventional, When pr create gets a 99-char title, Then it is refused with the squash suffix reserved", async () => {
  for (const name of ["commitlint.config.js", "commitlint.config.ts"]) {
    const { repo } = lintRepo({
      name,
      body: "export default { extends: ['@commitlint/config-conventional'] };",
    });
    const title = `feat(x): ${"a".repeat(90)}`;
    expect(title).toHaveLength(99);
    const result = await titled(repo, title);
    expect(refused(result), name).toBe(true);
    expect(result.stdout).toContain("over the 92 allowed");
    expect(result.stdout).toContain("(#N)");
  }
});

test("pr create: a type outside type-enum is refused, and valid titles (breaking mark, multi-scope) pass", async () => {
  const { repo } = lintRepo(json(CONVENTIONAL));
  const bad = await titled(repo, "wip: x");
  expect(refused(bad)).toBe(true);
  expect(bad.stdout).toContain("type-enum");
  for (const title of ["feat(cli)!: x", "fix(cli,core): y", "chore: z"])
    expect(refused(await titled(repo, title)), title).toBe(false);
});

test("pr create: Revert, Merge and fixup titles are ignored like commitlint's defaults, unless defaultIgnores is false", async () => {
  const { repo } = lintRepo(json(CONVENTIONAL));
  const long = `Revert "${"a".repeat(120)}"`;
  for (const title of [long, "Merge pull request #5 from o/x", "fixup! feat: x", "revert: x"])
    expect(refused(await titled(repo, title)), title).toBe(false);
  writeFileSync(
    path.join(repo.cwd, ".commitlintrc.json"),
    JSON.stringify({ ...CONVENTIONAL, defaultIgnores: false }),
  );
  expect(refused(await titled(repo, long))).toBe(true);
});

test("pr create: no commitlint config means no title check", async () => {
  const { repo } = lintRepo();
  expect(refused(await titled(repo, `whatever ${"a".repeat(200)}`))).toBe(false);
});

test("pr create: a JS config not naming config-conventional, one setting header-max-length, or a YAML config is not enforced and prints one note", async () => {
  for (const config of [
    { name: "commitlint.config.js", body: "export default { extends: ['@acme/commitlint'] };" },
    {
      name: "commitlint.config.mjs",
      body: "export default { extends: ['@commitlint/config-conventional'], rules: { 'header-max-length': [2, 'always', 200] } };",
    },
    { name: ".commitlintrc.yaml", body: "extends:\n  - '@commitlint/config-conventional'\n" },
  ]) {
    const { repo } = lintRepo(config);
    const result = await titled(repo, `wip: ${"a".repeat(200)}`);
    expect(refused(result), config.name).toBe(false);
    expect(result.stderr).toContain("title not pre-checked, CI checks it");
  }
});

test("pr create: a level-1 rule warns without refusing and a level-0 type-enum disables the type check", async () => {
  const warn = lintRepo(json({ rules: { "header-max-length": [1, "always", 20] } }));
  const warned = await titled(warn.repo, "feat: a title longer than twenty");
  expect(refused(warned)).toBe(false);
  expect(warned.stderr).toContain("warning: PR title is 32 characters");
  const off = lintRepo(json({ ...CONVENTIONAL, rules: { "type-enum": [0] } }));
  expect(refused(await titled(off.repo, "wip: x"))).toBe(false);
});

test("pr create --fill checks the derived title, and pr edit without --title is not checked", async () => {
  const { repo } = lintRepo(json(CONVENTIONAL));
  const filled = await run(["pr", "create", "--base", "main", "--fill", "--json"], repo.cwd);
  expect(refused(filled)).toBe(true);
  expect(filled.stdout).toContain("type-empty/subject-empty");
  // No --title: the edit goes on to the forge (the replay has no such PR), never to the title check.
  await expect(
    run(["pr", "edit", "--pr", "12", "--add-label", "x", "--json"], repo.cwd),
  ).rejects.toThrow("unrecorded gh call");
  const longEdit = await run(
    ["pr", "edit", "--pr", "12", "--title", `feat: ${"a".repeat(120)}`, "--json"],
    repo.cwd,
  );
  expect(refused(longEdit)).toBe(true);
});

/** A forge fixture whose PR has this title. */
const titledPr = (name: string, title: string) =>
  fixture(name).replace(/"number": *12,/u, `"number": 12, "title": ${JSON.stringify(title)},`);

test("Given a PR with a title, When workit pr merge lands it by a method that reads no title, Then its pr.merged row has the title with secrets removed", async () => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  const { repo } = setup("github", {
    ...mergeRoutes("github/pr-passing.json"),
    [GH_STATUS]: titledPr("github/pr-passing.json", `feat: zebras ${token}`),
  });
  grantMerge(repo);
  await verdict(repo);
  await run(["pr", "merge", "--method", "rebase", "--keep-branch", "--json"], repo.cwd);
  const [row] = rows(repo.cwd, "pr.merged");
  expect(row.title).toStartWith("feat: zebras ");
  expect(JSON.stringify(row)).not.toContain(token);
  const listed = await run(["ledger", "list"], repo.cwd);
  expect(listed.stdout).toContain("feat: zebras");
});

test("Given a PR merged elsewhere, When pr status or verify-delivery first sees it, Then the row has the title; without one in the answer it has none", async () => {
  let status = fixture("github/pr-merged.json");
  const { repo } = setup("github", { ...githubBase(), [GH_STATUS]: () => status });
  await run(["verify-delivery", "merged", "--pr", "12", "--json"], repo.cwd);
  expect(rows(repo.cwd, "delivery.verified")[0]).not.toHaveProperty("title");
  status = titledPr("github/pr-merged.json", "fix: stripes");
  await run(["pr", "status", "--pr", "12", "--json"], repo.cwd);
  await run(["verify-delivery", "merged", "--pr", "12", "--json"], repo.cwd);
  expect(rows(repo.cwd, "pr.status").at(-1)).toMatchObject({
    state: "merged",
    title: "fix: stripes",
  });
  expect(rows(repo.cwd, "delivery.verified").at(-1)).toMatchObject({ title: "fix: stripes" });
});
