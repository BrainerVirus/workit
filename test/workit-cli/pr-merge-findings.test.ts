import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { runTaskCommand } from "@/packages/workit-cli/src/task";
import { closableFindingsForMergedPr } from "@/packages/workit-core/src/core/finding-pr";
import { success } from "@/packages/workit-core/src/core/task-contract";
import { TaskStore } from "@/packages/workit-core/src/core/task-store";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

// #1428: `workit pr merge` offers to close open findings that name the merged PR
// or whose merge verdict lists them as gone, and the offered command closes them
// recording the merged PR as proof.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-merge-findings-");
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

const taskCli = async (cwd: string, argv: string[]) => {
  let stdout = "";
  const code = await runTaskCommand([...argv, "--json"], {
    cwd,
    out: { write: (chunk) => void (stdout += chunk) },
    err: { write: () => {} },
  });
  return { code, json: () => JSON.parse(stdout) };
};

const GH_STATUS = 'graphql status {"owner":"o","name":"r","number":"12"}';

const setup = () => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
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
      merged = true;
      return JSON.stringify({ sha: "{{BASE}}", merged: true, message: "merged" });
    },
    [`POST repos/o/r/statuses/${head}`]: JSON.stringify({ id: 1 }),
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
  return { repo, head };
};

test("Given open findings naming PR #12 or listed in its merge verdict, When workit pr merge runs, Then it offers to close both and each resolves with merged-PR proof", async () => {
  const { repo } = setup();
  const scope = { description: "checkout", paths: ["."], exclusions: [] };
  const ref = { kind: "file", path: "feature.txt", digest: null };

  // Record two open findings (one naming #12, one to be named by the verdict) and one unrelated finding.
  const byRef = (
    await taskCli(repo.cwd, [
      "finding",
      "record",
      "--payload",
      JSON.stringify({
        claim: "retry bug addressed by PR #12",
        consequence: "retries stall",
        scope,
        refs: [ref],
      }),
    ])
  ).json().data.id as string;
  const byVerdict = (
    await taskCli(repo.cwd, [
      "finding",
      "record",
      "--payload",
      JSON.stringify({
        claim: "missing null check on parser output",
        consequence: "throws on empty body",
        scope,
        refs: [ref],
      }),
    ])
  ).json().data.id as string;
  const unrelated = (
    await taskCli(repo.cwd, [
      "finding",
      "record",
      "--payload",
      JSON.stringify({
        claim: "unrelated follow-up for #99",
        consequence: "minor",
        scope,
        refs: [ref],
      }),
    ])
  ).json().data.id as string;

  // Non-author verifier records verdict naming `byVerdict` as gone.
  const verdict = await run(
    [
      "ledger",
      "verdict",
      "verified",
      "--how",
      `checked end-to-end; finding ${byVerdict.slice(0, 8)} is gone`,
    ],
    repo.cwd,
    "verifier-1",
  );
  expect(verdict.code, verdict.stdout + verdict.stderr).toBe(0);

  const merged = await run(["pr", "merge", "--pr", "12", "--json"], repo.cwd, "author-1");
  expect(merged.code, merged.stdout + merged.stderr).toBe(0);
  const closable = merged.json().data.closableFindings as Array<{
    id: string;
    matchedBy: string;
    command: string;
  }>;
  expect(closable.map(({ id, matchedBy }) => ({ id, matchedBy }))).toEqual([
    { id: byRef, matchedBy: "pr_ref" },
    { id: byVerdict, matchedBy: "verdict" },
  ]);
  expect(closable.some((item) => item.id === unrelated)).toBe(false);

  // Closing both offered findings succeeds with merged PR #12 recorded as proof.
  for (const item of closable) {
    const resolved = await taskCli(repo.cwd, [
      "finding",
      "resolve",
      "--payload",
      JSON.stringify({
        findingId: item.id.slice(0, 8),
        disposition: "fixed",
        reason: "merged in #12",
      }),
    ]);
    expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
    expect(resolved.json().data.data).toMatchObject({
      disposition: "fixed",
      resolution: {
        evidenceIds: [],
        mergedPr: { pr: 12 },
      },
    });
  }
});

test("Given a closed task holding an open finding naming PR #12, When closableFindingsForMergedPr runs, Then the closed task's finding is skipped", async () => {
  const { repo } = setup();
  const scope = { description: "checkout", paths: ["."], exclusions: [] };
  const ref = { kind: "file", path: "feature.txt", digest: null };
  const recorded = await taskCli(repo.cwd, [
    "finding",
    "record",
    "--payload",
    JSON.stringify({
      claim: "closed-task finding naming #12",
      consequence: "stale",
      scope,
      refs: [ref],
    }),
  ]);
  expect(recorded.code).toBe(0);

  // Mark the task closed in the store (simulating an already-closed task with an open finding).
  const store = new TaskStore(repo.cwd);
  const tasks = store.listTasks();
  expect(tasks.ok).toBe(true);
  if (!tasks.ok) throw new Error(tasks.error);
  const task = tasks.data[0];
  expect(closableFindingsForMergedPr(repo.cwd, { pr: 12, verdictId: null })).toHaveLength(1);
  const closed = store.mutateTask(
    task.id,
    task.revision,
    (current, mutation) =>
      success(mutation.revision, null, {
        ...current,
        status: "closed" as const,
        closure: {
          outcome: "stopped" as const,
          at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          summary: "stopped",
          decisionIds: [],
          evidenceIds: [],
        },
      }),
    new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  );
  expect(closed.ok).toBe(true);

  expect(closableFindingsForMergedPr(repo.cwd, { pr: 12, verdictId: null })).toEqual([]);
});
