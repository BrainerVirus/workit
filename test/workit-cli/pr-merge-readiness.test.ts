import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { success } from "@/packages/workit-core/src/forge/types";
import { pushPreflight } from "@/packages/workit-core/src/git/ops";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { stackDeps } from "@/packages/workit-core/src/stack";
import { makeStackForge, type StackForge } from "@/test/shared/helpers/stack-forge";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

// #1050: `pr merge` and `stack land` decide CI readiness through the
// readiness reducer, and the forge merge sends only the head the ready
// verdict read.

setDefaultTimeout(120_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
const originalStack = { ...stackDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-merge-ready-");
  configDir = configHome.configDir;
});
afterAll(() => configHome.restore());

const forges: StackForge[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  Object.assign(stackDeps, originalStack);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configDir, name), { force: true });
  for (const forge of forges.splice(0)) forge.cleanup();
});

const run = async (argv: string[], cwd: string, session = "lander-1") => {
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

/** A GitHub stack forge over `branches` (PRs from 11), merge granted, every branch verified. */
const setup = async (branches: string[]) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const forge = makeStackForge("github", branches);
  forges.push(forge);
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${forge.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { push: true, pr: true, merge: "verified" },
          verification: "self",
        },
      ],
    }),
  );
  Object.assign(forgeDeps, { runner: forge.runner, sleep: async () => {}, now: () => 0 });
  stackDeps.pushPlan = (cwd, branch) => {
    const plan = pushPreflight(cwd, { branch });
    return plan.ok
      ? success({ ...plan.data, remote: forge.bare, rawUrl: forge.bare, url: forge.bare })
      : plan;
  };
  forge.git("switch", "-q", branches.at(-1) as string);
  for (const branch of branches) {
    const verified = await run(
      ["ledger", "verdict", "verified", "--how", "exercised the CLI", "--branch", branch],
      forge.cwd,
      "reviewer-2",
    );
    expect(verified.code, verified.stderr).toBe(0);
  }
  return forge;
};

type Wrap = (args: readonly string[], reply: () => ReturnType<StackForge["runner"]>) => unknown;

/** Route every forge call through `wrap`, which may change a reply or act before it. */
const intercept = (forge: StackForge, wrap: Wrap) => {
  const inner = forge.runner;
  forge.runner = (bin, args, options) =>
    wrap(args, () => inner(bin, args, options)) as ReturnType<StackForge["runner"]>;
  Object.assign(forgeDeps, { runner: forge.runner });
};

/** PR `number`'s head check rollup replaced by `nodes`. */
const rollup = (forge: StackForge, number: number, nodes: unknown[]) =>
  intercept(forge, (_args, reply) => {
    const result = reply();
    const doc = (() => {
      try {
        return JSON.parse(result.stdout);
      } catch {
        return null;
      }
    })();
    const pr = doc?.data?.repository?.pullRequest;
    if (pr?.number !== number) return result;
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = nodes;
    return { ...result, stdout: JSON.stringify(doc) };
  });

/** Branch protection on main requires the `test` check. */
const requireTest = (forge: StackForge) =>
  intercept(forge, (args, reply) =>
    args.includes("repos/o/r/branches/main")
      ? {
          ...reply(),
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            protected: true,
            protection: { required_status_checks: { contexts: ["test"] } },
          }),
        }
      : reply(),
  );

const checkRun = (name: string, index: number, conclusion: string, isRequired = false) => ({
  __typename: "CheckRun",
  name,
  status: "COMPLETED",
  conclusion,
  detailsUrl: null,
  databaseId: 70 + index,
  checkSuite: null,
  isRequired,
});
const skipped = (name: string, index: number) => checkRun(name, index, "SKIPPED");

const mergeCalls = (forge: StackForge) =>
  forge.calls.filter((call) => call.method === "PUT" && call.endpoint.endsWith("/merge"));

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

test("Given a PR whose required check never registered, When pr merge runs past the grace, Then it refuses as not ready and sends no merge", async () => {
  const forge = await setup(["feature/a"]);
  requireTest(forge);
  rollup(forge, 11, []);
  const result = await run(["pr", "merge", "--pr", "11", "--json"], forge.cwd);
  expect(result.code, result.stdout).not.toBe(0);
  expect(result.json().data).toMatchObject({
    reason: "not_ready",
    next: "WAITING_CI",
    blockers: ["checks_pending"],
  });
  expect(mergeCalls(forge)).toEqual([]);
  expect(forge.prs.get(11)?.state).toBe("open");
});

test("Given a PR head that moved after the ready read, When pr merge runs, Then the merge is sent with the read head and refused", async () => {
  const forge = await setup(["feature/a"]);
  const read = forge.tip("feature/a") as string;
  intercept(forge, (args, reply) => {
    // Someone pushes between the gate's read and the merge call.
    if (args.some((arg) => arg.endsWith("/pulls/11/merge")))
      forge.commitElsewhere("feature/a", "late.txt", "late\n");
    return reply();
  });
  const result = await run(["pr", "merge", "--pr", "11", "--json"], forge.cwd);
  expect(result.code, result.stdout).not.toBe(0);
  expect(result.json().error).toContain("head_moved");
  expect(mergeCalls(forge).map((call) => call.vars.sha)).toEqual([read]);
  expect(forge.tip("feature/a")).not.toBe(read);
  expect(forge.writes).toEqual([]);
  expect(forge.prs.get(11)?.state).toBe("open");
  expect(rows(forge.cwd, "pr.merged")).toEqual([]);
});

test("Given a green PR head, When pr merge runs, Then it merges with sha= the ready head", async () => {
  const forge = await setup(["feature/a"]);
  const head = forge.tip("feature/a") as string;
  const result = await run(["pr", "merge", "--pr", "11", "--keep-branch", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({ number: 11, head });
  expect(mergeCalls(forge).map((call) => call.vars.sha)).toEqual([head]);
  expect(forge.writes).toEqual(["merge 11"]);
  expect(rows(forge.cwd, "pr.merged").map((row) => row.head)).toEqual([head]);
});

test("Given a skipped-only check set on a PR, When pr status and pr merge run, Then checks read pending and the merge waits on CI", async () => {
  const forge = await setup(["feature/a"]);
  rollup(forge, 11, [skipped("test", 0), skipped("lint", 1)]);
  const status = await run(["pr", "status", "--pr", "11", "--json"], forge.cwd);
  expect(status.json().data.checks).toMatchObject({ state: "pending", passing: 0 });
  expect(status.json().data).toMatchObject({ next: "WAITING_CI", babysit: "wait" });
  expect(rows(forge.cwd, "pr.status").at(-1)).toMatchObject({ pr: 11, checks: "pending" });
  const result = await run(["pr", "merge", "--pr", "11", "--json"], forge.cwd);
  expect(result.code, result.stdout).not.toBe(0);
  expect(result.json().data).toMatchObject({
    reason: "not_ready",
    next: "WAITING_CI",
    blockers: ["checks_not_registered"],
  });
  expect(mergeCalls(forge)).toEqual([]);
});

test("Given stack land on a stack whose top's CI is skipped-only, When it runs, Then it does not land that PR as ready", async () => {
  const forge = await setup(["feature/a", "feature/b"]);
  const planned = await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  expect(planned.code, planned.stderr + planned.stdout).toBe(0);
  rollup(forge, 12, [skipped("test", 0)]);
  const result = await run(["stack", "land", "--json"], forge.cwd);
  const data = result.json().data;
  expect(data.stoppedAt).toMatchObject({ pr: 12, reason: "not_ready" });
  expect(data.stoppedAt.detail).toContain("WAITING_CI (checks_not_registered)");
  expect(data.landed).toEqual([]);
  expect(mergeCalls(forge)).toEqual([]);
  expect(forge.prs.get(12)?.state).toBe("open");
});

test("Given a skipped required check (a path filter) and a passed optional one, When pr status and pr merge run, Then checks pass and it merges the ready head", async () => {
  const forge = await setup(["feature/a"]);
  requireTest(forge);
  rollup(forge, 11, [checkRun("test", 0, "SKIPPED", true), checkRun("lint", 1, "SUCCESS")]);
  const head = forge.tip("feature/a") as string;
  const status = await run(["pr", "status", "--pr", "11", "--json"], forge.cwd);
  expect(status.json().data.checks).toMatchObject({ state: "passing", passing: 1 });
  expect(status.json().data.next).toBe("READY");
  const result = await run(["pr", "merge", "--pr", "11", "--keep-branch", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(mergeCalls(forge).map((call) => call.vars.sha)).toEqual([head]);
  expect(forge.writes).toEqual(["merge 11"]);
});
