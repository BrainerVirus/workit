import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import type { ForgeRunner } from "@/packages/workit-core/src/forge/exec";
import { mergeGateDeps } from "@/packages/workit-core/src/forge/report";
import { success } from "@/packages/workit-core/src/forge/types";
import { pushPreflight } from "@/packages/workit-core/src/git/ops";
import {
  appendObserved,
  appendRow,
  ledgerPath,
  readLedger,
} from "@/packages/workit-core/src/ledger";
import {
  pruneMergedBranches,
  readStack,
  recordStack,
  stackDeps,
  stackFileName,
  stacksDir,
  withStackLock,
  writeStack,
} from "@/packages/workit-core/src/stack";
import { localLockHost, processStartOf } from "@/packages/workit-core/src/core/store-lock";
import { makeStackForge, type StackForge } from "@/test/shared/helpers/stack-forge";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

// S12 `workit stack plan|status|sync|land` over a real bare remote and a
// stateful fake gh/glab (squash merges really land in the bare repo).

setDefaultTimeout(120_000);

const MAIN = path.resolve(import.meta.dir, "..", "..", "packages", "workit-cli", "src", "main.ts");

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
const originalStack = { ...stackDeps };
const originalGate = { ...mergeGateDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-stack-config-");
  configDir = configHome.configDir;
});
afterAll(() => {
  configHome.restore();
});

const forges: StackForge[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  Object.assign(stackDeps, originalStack);
  Object.assign(mergeGateDeps, originalGate);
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

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

const setup = (
  kind: "github" | "gitlab",
  autonomy: Record<string, unknown> = {
    push: true,
    pr: true,
    merge: "verified",
  },
  branches?: string[],
  extension?: string,
) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const forge = makeStackForge(kind, branches, extension);
  forges.push(forge);
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${forge.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: kind, account: "octo" },
          autonomy,
          // The pre-#333 default: the non-author land gate these tests pin.
          verification: "self",
        },
      ],
    }),
  );
  Object.assign(forgeDeps, {
    runner: forge.runner,
    sleep: async () => {},
    now: () => 0,
  });
  // The checkout's push URL names the forge; real pushes go to the bare remote.
  stackDeps.pushPlan = (cwd, branch) => {
    const plan = pushPreflight(cwd, { branch });
    return plan.ok
      ? success({
          ...plan.data,
          remote: forge.bare,
          rawUrl: forge.bare,
          url: forge.bare,
        })
      : plan;
  };
  forge.git("switch", "-q", (branches ?? ["feature/d"]).at(-1) as string);
  return forge;
};

const verdict = (forge: StackForge, branch: string) =>
  run(
    ["ledger", "verdict", "verified", "--how", "exercised the CLI", "--branch", branch, "--json"],
    forge.cwd,
    "reviewer-2",
  );

const plan = async (forge: StackForge) => {
  const result = await run(
    ["stack", "plan", "feature/a", "feature/b", "feature/c", "feature/d", "--json"],
    forge.cwd,
  );
  expect(result.code, result.stderr + result.stdout).toBe(0);
  return result.json().data;
};

const isAncestor = (cwd: string, a: string, b: string) =>
  spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd }).status === 0;

// ---------------------------------------------------------------------------
// land (the spec acceptance), on both forges

for (const kind of ["github", "gitlab"] as const)
  test(`stack land (${kind}): given a 4-PR stack where PR1-2 are verified and READY and PR3 is unverified, with a merge grant, then the pre-flight names PR3 and PR4 and nothing merges; with --max 2 only PR1 and PR2 merge in order, PR3 is restacked and retargeted onto main, and PR4 is untouched`, async () => {
    const forge = setup(kind);
    const planned = await plan(forge);
    expect(planned.stack.branches.map((entry: { pr: number }) => entry.pr)).toEqual([
      11, 12, 13, 14,
    ]);
    expect((await verdict(forge, "feature/a")).code).toBe(0);
    expect((await verdict(forge, "feature/b")).code).toBe(0);
    const d = forge.tip("feature/d");
    const ready = await run(["stack", "status", "--json"], forge.cwd);
    expect(ready.json().data).toMatchObject({
      verdict: "READY",
      next: "workit stack land",
    });

    // #739: a refusal known up front lands nothing.
    const refused = await run(["stack", "land", "--json"], forge.cwd);
    expect(refused.code, refused.stderr + refused.stdout).toBe(0);
    expect(refused.json().data.landed).toEqual([]);
    expect(refused.json().data.stoppedAt).toMatchObject({
      pr: 13,
      reason: "no_verdict",
    });
    expect(
      refused
        .json()
        .data.preflight.map((entry: { pr: number; refused: { reason: string } | null }) => [
          entry.pr,
          entry.refused?.reason ?? "ok",
        ]),
    ).toEqual([
      [11, "ok"],
      [12, "ok"],
      [13, "no_verdict"],
      [14, "no_verdict"],
    ]);
    expect(forge.writes).toEqual([]);

    const result = await run(["stack", "land", "--max", "2", "--json"], forge.cwd);
    expect(result.code, result.stderr + result.stdout).toBe(0);
    const data = result.json().data;
    expect(data.landed.map((item: { pr: number }) => item.pr)).toEqual([11, 12]);
    expect(data.stoppedAt).toMatchObject({
      pr: 13,
      branch: "feature/c",
      reason: "max_reached",
    });
    expect(data.retargeted).toEqual([12, 13]);
    expect(forge.writes).toEqual(["merge 11", "retarget 12 main", "merge 12", "retarget 13 main"]);
    // PR3 now sits on the trunk that holds both squashes; PR4 kept its base and head.
    const trunk = forge.tip("main") as string;
    expect(forge.prs.get(13)).toMatchObject({ base: "main", state: "open" });
    expect(isAncestor(forge.bare, trunk, forge.tip("feature/c") as string)).toBe(true);
    expect(forge.prs.get(14)?.base).toBe("feature/c");
    expect(forge.tip("feature/d")).toBe(d);
    expect(forge.prs.get(11)?.state).toBe("merged");
    expect(forge.prs.get(12)?.state).toBe("merged");
    // PR2's verdict carried through its restack (same change on the new base).
    expect(rows(forge.cwd, "stack.restacked")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branch: "feature/b", patchEqual: true }),
        expect.objectContaining({ branch: "feature/c", patchEqual: true }),
      ]),
    );
    expect(rows(forge.cwd, "pr.merged").map((row) => row.pr)).toEqual([11, 12]);
    // The checkout is back where it was.
    expect(forge.git("symbolic-ref", "--short", "HEAD")).toBe("feature/d");
    const after = await run(["stack", "status", "--json"], forge.cwd);
    expect(after.json().data).toMatchObject({ verdict: "WAITING" });
    // PR3's restacked head: its CI reruns, and the land stopped at --max before awaiting it.
    expect(after.json().data.reason).toMatch(
      /^not_ready: (PR #|MR !)13 is WAITING_CI \(checks_pending\)$/u,
    );
  });

/** The forge's runner, but the base branch's head CI has one failing required check. */
const redBase = (forge: StackForge) => {
  const inner = forge.runner;
  forge.runner = (bin, args, options) => {
    if (args.includes("repos/o/r/branches/main"))
      return {
        status: 0,
        timedOut: false,
        missing: false,
        stderr: "",
        stdout: JSON.stringify({
          protected: true,
          protection: { required_status_checks: { contexts: ["test"] } },
        }),
      };
    if (args.some((arg) => arg.includes("object(expression:")))
      return {
        status: 0,
        timedOut: false,
        missing: false,
        stderr: "",
        stdout: JSON.stringify({
          data: {
            repository: {
              object: {
                oid: "basehead",
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "test",
                        status: "COMPLETED",
                        conclusion: "FAILURE",
                        detailsUrl: null,
                        databaseId: 1,
                        // A main-only workflow: the PR's head never runs it.
                        checkSuite: {
                          workflowRun: { databaseId: 1, workflow: { name: "Nightly" } },
                        },
                        isRequired: true,
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      };
    return inner(bin, args, options);
  };
  Object.assign(forgeDeps, { runner: forge.runner });
};

test("stack land: a red base refuses the merge, and --base-red-ok --reason passes through to every merge and is recorded", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  redBase(forge);
  const refused = await run(["stack", "land", "--max", "1", "--json"], forge.cwd);
  expect(refused.json().data.landed).toEqual([]);
  expect(refused.json().data.stoppedAt).toMatchObject({
    pr: 11,
    reason: "merge_refused",
  });
  expect(refused.json().data.stoppedAt.detail).toContain("base_red");
  expect(forge.writes).toEqual([]);

  const needsReason = await run(["stack", "land", "--base-red-ok"], forge.cwd);
  expect(needsReason.code).toBe(2);
  expect(needsReason.stderr).toContain("--base-red-ok needs --reason");

  const landed = await run(
    [
      "stack",
      "land",
      "--max",
      "1",
      "--base-red-ok",
      "--reason",
      "main CI is down for an unrelated outage",
      "--json",
    ],
    forge.cwd,
  );
  expect(landed.code, landed.stderr + landed.stdout).toBe(0);
  expect(landed.json().data.landed.map((item: { pr: number }) => item.pr)).toEqual([11]);
  expect(forge.writes).toContain("merge 11");
  expect(rows(forge.cwd, "pr.merged")[0]).toMatchObject({
    baseRedOk: "main CI is down for an unrelated outage",
  });
});

/** The forge's runner, but every PR (or each PR in `only`) reads as opened by another author. */
const othersPrs = (forge: StackForge, only?: readonly number[]) => {
  const inner = forge.runner;
  forge.runner = (bin, args, options) => {
    const result = inner(bin, args, options);
    const pull = args.map((arg) => /^repos\/o\/r\/pulls\/(\d+)$/u.exec(arg)).find(Boolean);
    if (!pull || (only && !only.includes(Number(pull[1])))) return result;
    try {
      const doc = JSON.parse(result.stdout) as { user?: { login?: string } };
      if (doc.user?.login !== "octo") return result;
      return { ...result, stdout: JSON.stringify({ ...doc, user: { login: "someone-else" } }) };
    } catch {
      return result;
    }
  };
  Object.assign(forgeDeps, { runner: forge.runner });
};

test("stack land (W2.19): another author's PR stops at others_pr; --others-pr --reason lands it and records who and why, as pr merge does", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  othersPrs(forge);
  const refused = await run(["stack", "land", "--max", "1", "--json"], forge.cwd);
  expect(refused.json().data.landed).toEqual([]);
  expect(refused.json().data.stoppedAt).toMatchObject({ pr: 11, reason: "merge_refused" });
  expect(refused.json().data.stoppedAt.detail).toContain("others_pr");
  expect(forge.writes).toEqual([]);

  const needsReason = await run(["stack", "land", "--others-pr"], forge.cwd);
  expect(needsReason.code).toBe(2);
  expect(needsReason.stderr).toContain("--others-pr needs --reason");

  const landed = await run(
    [
      "stack",
      "land",
      "--max",
      "1",
      "--others-pr",
      "--reason",
      "the user asked to land Ana's stack",
      "--json",
    ],
    forge.cwd,
  );
  expect(landed.code, landed.stderr + landed.stdout).toBe(0);
  expect(landed.json().data.landed.map((item: { pr: number }) => item.pr)).toEqual([11]);
  expect(forge.writes).toContain("merge 11");
  expect(rows(forge.cwd, "pr.merged")[0]).toMatchObject({
    othersPr: {
      author: "someone-else",
      login: "octo",
      reason: "the user asked to land Ana's stack",
    },
  });
});

test("stack land: given no merge grant, then nothing merges and it stops at verified, ready", async () => {
  const forge = setup("github", { push: true, pr: true, merge: false });
  await plan(forge);
  await verdict(forge, "feature/a");
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [],
    stoppedAt: { pr: 11, reason: "grant_required", ready: true },
  });
  expect(result.json().data.stoppedAt.unblock).toContain("workit grant set w merge=verified");
  expect(forge.writes).toEqual([]);
  const human = await run(["stack", "land"], forge.cwd);
  expect(human.stdout).toContain("grant_required (verified, ready)");
});

test("stack land: given a workspace without a merge grant (default ceiling), when the agent attempts a merge, then it is denied with the grant needed and the stack stops at verified, ready", async () => {
  // No `merge` key at all: D4 defaults allow push/pr but stop before merging.
  const forge = setup("github", { push: true, pr: true });
  await plan(forge);
  await verdict(forge, "feature/a");
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [],
    stoppedAt: { pr: 11, reason: "grant_required", ready: true },
  });
  expect(result.json().data.stoppedAt.unblock).toContain("workit grant set w merge=verified");
  expect(forge.writes).toEqual([]);
  const human = await run(["stack", "land"], forge.cwd);
  expect(human.stdout).toContain("grant_required (verified, ready)");
});

// `merge: true` lands only verified PRs unless the user asked for an
// explicit, recorded `--unverified --reason`; `merge: "verified"` never.
const MERGE_TRUE = { push: true, pr: true, merge: true };

test("stack land: given merge: true and no verdict on the root, then it stops at no_verdict and names the verifier and the --unverified bypass", async () => {
  const forge = setup("github", MERGE_TRUE);
  await plan(forge);
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [],
    stoppedAt: { pr: 11, reason: "no_verdict" },
  });
  expect(result.json().data.stoppedAt.unblock).toContain("workit ledger verdict verified");
  expect(result.json().data.stoppedAt.unblock).toContain(
    'workit stack land --unverified --reason "<why>"',
  );
  expect(forge.writes).toEqual([]);
});

test("stack land: given merge: true, when --unverified --reason is passed, then a verified PR lands normally and an unverified one lands with a bypass row", async () => {
  const forge = setup("github", MERGE_TRUE);
  await plan(forge);
  await verdict(forge, "feature/a");
  const b = forge.tip("feature/b");
  const result = await run(
    ["stack", "land", "--max", "2", "--unverified", "--reason", "user asked to land now", "--json"],
    forge.cwd,
  );
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const data = result.json().data;
  expect(data.landed.map((item: { pr: number }) => item.pr)).toEqual([11, 12]);
  expect(data.landed[0].unverified).toBeNull();
  const bypass = rows(forge.cwd, "merge.unverified");
  expect(bypass).toEqual([
    expect.objectContaining({
      observer: "workit_cli",
      actor: expect.objectContaining({ session: "lander-1" }),
      branch: "feature/b",
      pr: 12,
      reason: "user asked to land now",
    }),
  ]);
  // The bypass names the head that was merged: feature/b restacked onto main.
  expect(bypass[0].head).not.toBe(b);
  const merged = rows(forge.cwd, "pr.merged").find((row) => row.pr === 12);
  expect(bypass[0].head).toBe(merged?.head ?? "(no pr.merged row)");
  expect(data.landed[1].unverified).toBe(String(bypass[0].id));
  expect(forge.prs.get(12)?.state).toBe("merged");
});

test("stack land: --unverified without --reason is a usage error and nothing moves", async () => {
  const forge = setup("github", MERGE_TRUE);
  await plan(forge);
  const result = await run(["stack", "land", "--unverified", "--json"], forge.cwd);
  expect(result.code).toBe(2);
  expect(result.stderr + result.stdout).toContain("--unverified needs --reason");
  expect(forge.writes).toEqual([]);
});

test('stack land: given merge: "verified", then --unverified is refused, naming why, and nothing moves', async () => {
  const forge = setup("github");
  await plan(forge);
  const result = await run(
    ["stack", "land", "--unverified", "--reason", "user asked", "--json"],
    forge.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json().error).toContain(
    'grants merge: "verified", which never lands without an accepted independent verdict',
  );
  expect(forge.writes).toEqual([]);
  expect(rows(forge.cwd, "merge.unverified")).toEqual([]);
});

test("stack land: given merge: true and a current independent failed verdict on the root, then --unverified stops at failed_verdict and nothing moves", async () => {
  const forge = setup("github", MERGE_TRUE);
  await plan(forge);
  const failed = await run(
    ["ledger", "verdict", "failed", "--how", "broke it", "--branch", "feature/a", "--json"],
    forge.cwd,
    "reviewer-2",
  );
  expect(failed.code).toBe(0);
  const result = await run(
    ["stack", "land", "--unverified", "--reason", "user asked", "--json"],
    forge.cwd,
  );
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [],
    stoppedAt: {
      pr: 11,
      reason: "failed_verdict",
      unblock: expect.stringMatching(/workit ledger void --cwd \S+/u),
    },
  });
  expect(forge.writes).toEqual([]);
  expect(rows(forge.cwd, "merge.unverified")).toEqual([]);
});

test("stack land: --unverified without a merge grant is refused up front with grant_required", async () => {
  const forge = setup("github", { push: true, pr: true, merge: false });
  await plan(forge);
  const result = await run(
    ["stack", "land", "--unverified", "--reason", "user asked", "--json"],
    forge.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("grant_required");
  expect(result.json().unblock).toContain("workit grant set w merge=");
  expect(forge.writes).toEqual([]);
});

test("stack land: given merge: true and an accepted verdict on the root, then the root lands without a bypass row", async () => {
  const forge = setup("github", MERGE_TRUE);
  await plan(forge);
  await verdict(forge, "feature/a");
  const result = await run(["stack", "land", "--max", "1", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [{ pr: 11, unverified: null }],
    stoppedAt: { pr: 12, reason: "max_reached" },
  });
  expect(rows(forge.cwd, "merge.unverified")).toEqual([]);
});

test("stack land under proportional (#333): a small root PR (lane self) lands on the author's --self verdict; the next one still stops", async () => {
  // Code files: a `.txt` change is docs, lane none.
  const forge = setup("github", undefined, undefined, "ts");
  // Drop the pinned `verification: self`: the proportional default.
  const file = path.join(configDir, "workspaces.json");
  const document = JSON.parse(readFileSync(file, "utf8"));
  delete document.workspaces[0].verification;
  writeFileSync(file, JSON.stringify(document));
  await plan(forge);
  const none = await run(["stack", "land", "--json"], forge.cwd);
  expect(none.json().data).toMatchObject({ landed: [], stoppedAt: { pr: 11 } });
  expect(none.json().data.stoppedAt.detail).toContain("lane self");
  expect(none.json().data.stoppedAt.unblock).toContain(
    "workit ledger verdict tests-verified --self",
  );
  const self = await run(
    ["ledger", "verdict", "tests-verified", "--self", "--how", "bun test", "--branch", "feature/a"],
    forge.cwd,
  );
  expect(self.code, self.stderr + self.stdout).toBe(0);
  const next = await run(["stack", "land", "--json"], forge.cwd);
  expect(next.json().data).toMatchObject({
    landed: [],
    preflight: [{ pr: 11, refused: null }, { pr: 12, refused: { pr: 12 } }, {}, {}],
    stoppedAt: { pr: 12 },
  });
  const result = await run(["stack", "land", "--max", "1", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [{ pr: 11, unverified: null }],
    stoppedAt: { pr: 12 },
  });
  expect(rows(forge.cwd, "merge.unverified")).toEqual([]);
});

test("stack land: given only a hand-appended verdict on the root, then it stops at no_verdict and nothing merges (N1)", async () => {
  const forge = setup("github", MERGE_TRUE);
  await plan(forge);
  const file = ledgerPath(forge.cwd);
  if (!file.ok) throw new Error(file.error);
  // The first row of a new ledger: nothing chained before it (it reads legacy).
  mkdirSync(path.dirname(file.value), { recursive: true });
  appendFileSync(
    file.value,
    `${JSON.stringify({ v: 1, id: "forged-root", at: new Date().toISOString(), type: "verdict", kind: "review", result: "verified", how: "x", branch: "feature/a", head: forge.git("rev-parse", "feature/a"), observer: "agent_asserted", self: false, selfReason: null, sessionSource: "env", actor: { host: "cli", session: "totally-independent", agentId: null } })}\n`,
  );
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [],
    stoppedAt: { pr: 11, reason: "needs_verdict" },
  });
  expect(result.json().data.stoppedAt.detail).toContain("(unsigned)");
  expect(forge.writes).toEqual([]);
});

test("stack land --dry-run: reports the pre-flight and the --max run and mutates nothing", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  await verdict(forge, "feature/b");
  const dir = stacksDir(forge.cwd);
  if (!dir.ok) throw new Error(dir.error);
  const file = path.join(dir.data, stackFileName("feature/a"));
  const before = readFileSync(file, "utf8");
  const ledgerBefore = readLedger(forge.cwd);
  const tips = ["main", "feature/a", "feature/b", "feature/c", "feature/d"].map(forge.tip);
  const refs = forge.git("for-each-ref");
  const result = await run(["stack", "land", "--dry-run", "--json"], forge.cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(result.json().data).toMatchObject({
    dryRun: true,
    landed: [],
    wouldLand: [],
    stoppedAt: { pr: 13, reason: "no_verdict" },
  });
  const limited = await run(["stack", "land", "--dry-run", "--max", "2", "--json"], forge.cwd);
  expect(limited.json().data).toMatchObject({
    wouldLand: [
      { pr: 11, branch: "feature/a" },
      { pr: 12, branch: "feature/b" },
    ],
    stoppedAt: { pr: 13, reason: "max_reached" },
    complete: false,
  });
  expect(forge.writes).toEqual([]);
  expect(["main", "feature/a", "feature/b", "feature/c", "feature/d"].map(forge.tip)).toEqual(tips);
  expect(forge.git("for-each-ref")).toBe(refs);
  expect(readFileSync(file, "utf8")).toBe(before);
  const ledgerAfter = readLedger(forge.cwd);
  expect(ledgerAfter.ok && ledgerAfter.value.rows.length).toBe(
    ledgerBefore.ok && ledgerBefore.value.rows.length,
  );
});

test("stack land --max 1 lands only the root and stops with max_reached", async () => {
  const forge = setup("gitlab");
  await plan(forge);
  await verdict(forge, "feature/a");
  await verdict(forge, "feature/b");
  const result = await run(["stack", "land", "--max", "1", "--json"], forge.cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [{ pr: 11 }],
    stoppedAt: { pr: 12, reason: "max_reached" },
  });
  expect(forge.prs.get(12)).toMatchObject({ base: "main", state: "open" });
});

test("stack land: given a restacked PR that somebody else pushed to meanwhile, then the land stops after about a minute, not at its CI timeout (#1384)", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  await verdict(forge, "feature/b");
  const inner = forge.runner;
  Object.assign(forgeDeps, {
    runner: (...[bin, args, options]: Parameters<ForgeRunner>) => {
      const answer = inner(bin, args, options);
      const tip = forge.tip("feature/b");
      return forge.prs.get(11)?.state === "merged" && args.includes("number=12") && tip
        ? { ...answer, stdout: answer.stdout.replaceAll(tip, "f".repeat(40)) }
        : answer;
    },
  });
  let slept = 0;
  forgeDeps.sleep = async (ms: number) => void (slept += ms);
  const result = await run(["stack", "land", "--max", "2", "--json"], forge.cwd);
  const data = result.json().data;
  expect(
    (data.landed ?? data.land.landed).map((item: { pr: number }) => item.pr),
    result.stdout,
  ).toEqual([11]);
  expect(slept).toBeGreaterThan(0);
  expect(slept).toBeLessThan(5 * 60_000);
});

test("stack land: a failing PR stops the run with not_ready and the unblock to inspect it", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  forge.failing.add(forge.tip("feature/a") as string);
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.json().data).toMatchObject({
    landed: [],
    stoppedAt: { pr: 11, reason: "not_ready" },
  });
  expect(result.json().data.stoppedAt.detail).toContain("FIX_CI");
  expect(forge.writes).toEqual([]);
});

test("stack status and land --dry-run: a root PR that does not target the trunk is WAITING with base_not_trunk", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  (forge.prs.get(11) as { base: string }).base = "develop";
  forge.git("push", "-q", forge.bare, "main:refs/heads/develop");
  const status = await run(["stack", "status", "--json"], forge.cwd);
  expect(status.json().data).toMatchObject({
    verdict: "WAITING",
    next: "workit stack sync",
  });
  expect(status.json().data.reason).toContain("base_not_trunk");
  const dry = await run(["stack", "land", "--dry-run", "--json"], forge.cwd);
  expect(dry.json().data).toMatchObject({
    wouldLand: [],
    stoppedAt: { pr: 11, reason: "base_not_trunk" },
  });
});

// ---------------------------------------------------------------------------
// sync

test("stack sync: after the root was squash-merged on the forge, the rest is restacked in order, lease-pushed and PR2 retargeted; status reads ADVANCE before and READY once CI reruns", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/b");
  const oldB = forge.tip("feature/b") as string;
  forge.mergeExternally(11);
  const advance = await run(["stack", "status", "--json"], forge.cwd);
  expect(advance.json().data).toMatchObject({
    verdict: "ADVANCE",
    next: "workit stack sync  # sync the child onto main: restack feature/b and retarget PR #12",
  });

  const result = await run(["stack", "sync", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const data = result.json().data;
  expect(data.merged).toEqual([{ branch: "feature/a", pr: 11 }]);
  expect(data.steps.map((step: { branch: string }) => step.branch)).toEqual([
    "feature/b",
    "feature/c",
    "feature/d",
  ]);
  expect(data.steps[0]).toMatchObject({
    parent: "main",
    restack: { carried: true },
    push: { pushed: true, forced: true },
    retarget: { from: "feature/a", to: "main" },
  });
  const trunk = forge.tip("main") as string;
  expect(forge.tip("feature/b")).not.toBe(oldB);
  expect(isAncestor(forge.bare, trunk, forge.tip("feature/b") as string)).toBe(true);
  for (const [parent, child] of [
    ["feature/b", "feature/c"],
    ["feature/c", "feature/d"],
  ])
    expect(isAncestor(forge.bare, forge.tip(parent) as string, forge.tip(child) as string)).toBe(
      true,
    );
  // Every push was leased on the tip the stack last saw.
  expect(rows(forge.cwd, "push.verified").map((row) => [row.branch, row.forced])).toEqual([
    ["feature/b", true],
    ["feature/c", true],
    ["feature/d", true],
  ]);
  // The verdict on feature/b carried across the restack.
  const check = await run(["ledger", "check", "--branch", "feature/b", "--json"], forge.cwd);
  expect(check.json().data).toMatchObject({ accepted: { accepted: true } });
  // CI runs again on the new head (it is never carried): pending first, then READY.
  const pr = await run(["pr", "status", "--pr", "12", "--json"], forge.cwd);
  expect(pr.code, pr.stderr).toBe(0);
  expect(pr.json().data).toMatchObject({
    base: "main",
    next: "WAITING_CI",
    verdict: { accepted: true, basis: "carried" },
  });
  const ready = await run(["stack", "status", "--json"], forge.cwd);
  expect(ready.json().data).toMatchObject({ verdict: "READY" });
  // Idempotent: a second sync moves nothing.
  const again = await run(["stack", "sync", "--json"], forge.cwd);
  expect(again.json().data.steps.every((step: { restack: unknown }) => step.restack === null)).toBe(
    true,
  );
});

const localBranch = (forge: StackForge, branch: string) =>
  forge.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`) || null;

test("stack restack (#506): after the root was squash-merged, the child is rebased onto main past the old root tip, its PR retargeted to main, and the merged root branch deleted locally", async () => {
  const forge = setup("github");
  await plan(forge);
  const oldA = localBranch(forge, "feature/a") as string;
  forge.mergeExternally(11);
  const result = await run(["stack", "restack", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const data = result.json().data;
  expect(data.merged).toEqual([{ branch: "feature/a", pr: 11 }]);
  expect(data.steps[0]).toMatchObject({
    branch: "feature/b",
    parent: "main",
    restack: { from: oldA },
    retarget: { from: "feature/a", to: "main" },
  });
  expect(data.pruned).toEqual({ deleted: [{ branch: "feature/a", sha: oldA }], kept: [] });
  expect(localBranch(forge, "feature/a")).toBeNull();
  expect(rows(forge.cwd, "stack.branch.deleted")).toMatchObject([
    { branch: "feature/a", head: oldA, pr: 11, because: "merged_head" },
  ]);
  // feature/b carries only its own commits on top of main: none of a's pre-squash ones.
  expect(isAncestor(forge.cwd, oldA, "feature/b")).toBe(false);
  expect(isAncestor(forge.cwd, "origin/main", "feature/b")).toBe(true);
  expect(forge.prs.get(12)?.base).toBe("main");
  // The other branches stay; a second run deletes nothing more.
  for (const branch of ["feature/b", "feature/c", "feature/d"])
    expect(localBranch(forge, branch)).not.toBeNull();
  const again = await run(["stack", "restack", "--json"], forge.cwd);
  expect(again.code, again.stderr + again.stdout).toBe(0);
  expect(again.json().data.pruned).toEqual({ deleted: [], kept: [] });
  const text = await run(["stack", "restack"], forge.cwd);
  expect(text.stdout).toContain("synced stack");
});

test("stack restack: the restore sha of a deleted branch is printed", async () => {
  const forge = setup("github");
  await plan(forge);
  const oldA = localBranch(forge, "feature/a") as string;
  forge.mergeExternally(11);
  const result = await run(["stack", "restack"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain(
    `deleted merged branch feature/a at ${oldA} (local; restore: git branch feature/a ${oldA})`,
  );
});

test("stack restack (RED for the data-loss finding): a merged branch whose recorded tip has a commit never pushed, while the PR merged at an older head, is kept", async () => {
  const forge = setup("github");
  await plan(forge);
  onBranch(forge, "feature/a", () => {
    writeFileSync(path.join(forge.cwd, "unpushed.txt"), "only here\n");
    forge.git("add", "unpushed.txt");
    forge.git("commit", "-qm", "chore: unpushed");
  });
  const unpushed = localBranch(forge, "feature/a") as string;
  // Re-plan: the stack now records the unpushed tip as feature/a's head.
  const replan = await run(["stack", "plan", "--json"], forge.cwd);
  expect(replan.code, replan.stderr + replan.stdout).toBe(0);
  forge.mergeExternally(11);
  const result = await run(["stack", "restack", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const pruned = result.json().data.pruned;
  expect(pruned.deleted).toEqual([]);
  expect(pruned.kept).toHaveLength(1);
  expect(pruned.kept[0].branch).toBe("feature/a");
  expect(pruned.kept[0].reason).toContain("could lose commits");
  expect(localBranch(forge, "feature/a")).toBe(unpushed);
  expect(rows(forge.cwd, "stack.branch.deleted")).toEqual([]);
});

test("stack restack: a merged branch checked out in another worktree is kept with that reason", async () => {
  const forge = setup("github");
  await plan(forge);
  forge.mergeExternally(11);
  const other = path.join(forge.root, "a-checkout");
  forge.git("worktree", "add", "-q", other, "feature/a");
  const result = await run(["stack", "restack", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data.pruned.deleted).toEqual([]);
  expect(result.json().data.pruned.kept[0].branch).toBe("feature/a");
  expect(result.json().data.pruned.kept[0].reason).toContain(`checked out in ${other}`);
  expect(localBranch(forge, "feature/a")).not.toBeNull();
});

test("stack restack: a failed sync prunes nothing", async () => {
  const forge = setup("github");
  await plan(forge);
  forge.mergeExternally(11);
  writeFileSync(path.join(forge.cwd, "README.md"), "local edit\n");
  const result = await run(["stack", "restack", "--json"], forge.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("dirty_worktree");
  expect(localBranch(forge, "feature/a")).not.toBeNull();
  expect(rows(forge.cwd, "stack.branch.deleted")).toEqual([]);
});

test("pruneMergedBranches: the trunk, a protected branch and an entry with no recorded head are never deleted; a recorded one on the trunk is", async () => {
  const forge = setup("github");
  forge.git("fetch", "-q", "origin");
  const trunk = forge.git("rev-parse", "origin/main");
  for (const branch of ["develop", "feature/x", "feature/y"]) forge.git("branch", branch, trunk);
  // gitflow protects develop.
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "gitflow" } }),
  );
  const merged = { pr: null, mergeSha: null, at: new Date(0).toISOString() };
  const entry = (branch: string, lastHead: string | null) => ({
    branch,
    parent: "main",
    pr: null,
    lastHead,
    lastParentHead: null,
    patchId: null,
    merged,
  });
  const actor = { host: "test", session: "lander-1", agentId: null };
  const outcome = pruneMergedBranches(
    forge.cwd,
    null,
    {
      v: 1,
      name: "crafted",
      trunk: "main",
      forge: null,
      repo: null,
      branches: [
        entry("main", trunk),
        entry("develop", trunk),
        entry("feature/x", null),
        entry("feature/y", trunk),
      ],
      updatedAt: "",
    },
    { dryRun: false, actor },
  );
  expect(outcome.deleted).toEqual([{ branch: "feature/y", sha: trunk }]);
  expect(outcome.kept.map((item) => item.branch)).toEqual(["develop", "feature/x"]);
  expect(outcome.kept[0].reason).toContain("protected");
  expect(outcome.kept[1].reason).toContain("not recorded");
  expect(localBranch(forge, "main")).not.toBeNull();
  for (const branch of ["develop", "feature/x"]) expect(localBranch(forge, branch)).toBe(trunk);
  expect(localBranch(forge, "feature/y")).toBeNull();
  expect(rows(forge.cwd, "stack.branch.deleted")).toMatchObject([
    { branch: "feature/y", because: "on_trunk" },
  ]);
});

test("stack restack: a merged branch with local commits the stack never recorded, or one checked out, is kept and named; --dry-run deletes nothing", async () => {
  const forge = setup("github");
  await plan(forge);
  forge.mergeExternally(11);
  const dry = await run(["stack", "restack", "--dry-run", "--json"], forge.cwd);
  expect(dry.code, dry.stderr + dry.stdout).toBe(0);
  expect(dry.json().data.pruned).toEqual({
    deleted: [{ branch: "feature/a", sha: localBranch(forge, "feature/a") }],
    kept: [],
  });
  expect(localBranch(forge, "feature/a")).not.toBeNull();
  onBranch(forge, "feature/a", () => {
    writeFileSync(path.join(forge.cwd, "late.txt"), "late\n");
    forge.git("add", "late.txt");
    forge.git("commit", "-qm", "chore: late");
  });
  const result = await run(["stack", "restack", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data.pruned.deleted).toEqual([]);
  expect(result.json().data.pruned.kept[0]).toMatchObject({ branch: "feature/a" });
  expect(result.json().data.pruned.kept[0].reason).toContain("not recorded");
  expect(localBranch(forge, "feature/a")).not.toBeNull();
});

test("stack sync: a restack conflict stops blocked with the rebase-continue unblock; unprocessed branches keep their recorded state; continuing resumes", async () => {
  // Code files: a docs-only resolution would carry the verdict (#334).
  const forge = setup("github", undefined, undefined, "ts");
  const planned = await plan(forge);
  await verdict(forge, "feature/b");
  forge.mergeExternally(11);
  // Someone lands a conflicting b.ts on main.
  forge.commitElsewhere("main", "b.ts", "conflicting\n");
  const result = await run(["stack", "sync", "--json"], forge.cwd);
  expect(result.code).toBe(3);
  const json = result.json();
  expect(json).toMatchObject({
    code: "blocked",
    data: { conflict: "feature/b" },
  });
  expect(json.unblock).toContain("git rebase --continue, then workit stack sync");
  const stack = readStack(forge.cwd, "feature/a");
  if (!stack.ok || !stack.data) throw new Error("no stack");
  const byBranch = new Map(stack.data.branches.map((entry) => [entry.branch, entry]));
  const plannedBy = new Map(
    planned.stack.branches.map((entry: { branch: string }) => [entry.branch, entry]),
  );
  for (const branch of ["feature/c", "feature/d"])
    expect(byBranch.get(branch) as unknown).toEqual(plannedBy.get(branch));
  // The branch being moved keeps its last verified state plus what is moving.
  const { pendingRestack, ...recordedB } = byBranch.get("feature/b") as Record<string, unknown>;
  expect(recordedB).toEqual(plannedBy.get("feature/b") as Record<string, unknown>);
  expect(pendingRestack).toMatchObject({
    tip: planned.stack.branches[1].lastHead,
  });
  expect(forge.writes).toEqual(["merge 11 (external)"]);

  // The rebase ran in a temporary worktree under the store, never in the
  // user's checkout, which is still on feature/d and clean.
  const worktree: string = json.data.worktree;
  expect(
    worktree.startsWith(forge.git("rev-parse", "--path-format=absolute", "--git-common-dir")),
  ).toBe(true);
  expect(forge.git("symbolic-ref", "--short", "HEAD")).toBe("feature/d");
  expect(forge.git("status", "--porcelain")).toBe("");
  // Resolve there and continue.
  writeFileSync(path.join(worktree, "b.ts"), "b\n");
  spawnSync("git", ["add", "b.ts"], { cwd: worktree });
  spawnSync("git", ["rebase", "--continue"], {
    cwd: worktree,
    env: { ...process.env, GIT_EDITOR: "true" },
  });
  const oldRemoteB = forge.tip("feature/b");
  // The resolved change differs from what was reviewed: refused, nothing pushed.
  const changed = await run(["stack", "sync", "--json"], forge.cwd);
  expect(changed.code).toBe(3);
  expect(changed.json()).toMatchObject({
    code: "blocked",
    data: { reason: "content_changed", branch: "feature/b" },
  });
  expect(changed.json().unblock).toContain("workit stack sync --force");
  expect(forge.tip("feature/b")).toBe(oldRemoteB);
  // Pushed only when forced on purpose.
  // Only a named branch can be forced; a bare --force is a usage error.
  expect((await run(["stack", "sync", "--force", "--json"], forge.cwd)).code).toBe(2);
  expect((await run(["stack", "sync", "--force", "feature/zz", "--json"], forge.cwd)).code).toBe(2);
  // Forcing another branch does not cover feature/b.
  const other = await run(["stack", "sync", "--force", "feature/c", "--json"], forge.cwd);
  expect(other.json()).toMatchObject({
    data: { reason: "content_changed", branch: "feature/b" },
  });
  expect(forge.tip("feature/b")).toBe(oldRemoteB);
  const resumed = await run(["stack", "sync", "--force", "feature/b", "--json"], forge.cwd);
  expect(resumed.code, resumed.stderr + resumed.stdout).toBe(0);
  expect(resumed.json().data.steps[0]).toMatchObject({
    branch: "feature/b",
    restack: { carried: false },
    retarget: { to: "main" },
  });
  // A resolved conflict is a different change: the verdict does not carry.
  const check = await run(["ledger", "check", "--branch", "feature/b", "--json"], forge.cwd);
  expect(check.json().data).toMatchObject({
    current: { basis: "stale" },
    accepted: { accepted: false },
  });
  expect(
    isAncestor(forge.bare, forge.tip("main") as string, forge.tip("feature/b") as string),
  ).toBe(true);
});

test("stack sync --local rebases without the forge, and --dry-run reports without moving refs", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  forge.git("switch", "-q", "feature/b");
  const planned = await run(["stack", "plan", "--json"], forge.cwd);
  expect(planned.code, planned.stderr).toBe(0);
  expect(
    planned.json().data.stack.branches.map((entry: { branch: string }) => entry.branch),
  ).toEqual(["feature/a", "feature/b"]);
  forge.commitElsewhere("main", "other.txt", "x\n");
  const refs = forge.git("for-each-ref", "refs/heads");
  const dry = await run(["stack", "sync", "--local", "--dry-run", "--json"], forge.cwd);
  expect(dry.code, dry.stderr).toBe(0);
  expect(dry.json().data.steps[0]).toMatchObject({
    branch: "feature/a",
    restack: { head: null },
  });
  expect(forge.git("for-each-ref", "refs/heads")).toBe(refs);
  const local = await run(["stack", "sync", "--local", "--json"], forge.cwd);
  expect(local.code, local.stderr).toBe(0);
  forge.git("fetch", "-q", "origin");
  expect(isAncestor(forge.cwd, "origin/main", "feature/a")).toBe(true);
  expect(isAncestor(forge.cwd, "feature/a", "feature/b")).toBe(true);
  expect(forge.writes).toEqual([]);
  expect(rows(forge.cwd, "push.verified")).toEqual([]);
});

// ---------------------------------------------------------------------------
// single writer and store root

const lockOf = (forge: StackForge) => {
  const dir = stacksDir(forge.cwd);
  if (!dir.ok) throw new Error(dir.error);
  return path.join(dir.data, `${stackFileName("feature/a")}.lock`);
};
const holdLock = (lock: string, owner: Record<string, unknown> | string, ageMs = 0) => {
  mkdirSync(lock, { recursive: true });
  const file = path.join(lock, "owner");
  writeFileSync(file, typeof owner === "string" ? owner : JSON.stringify(owner));
  const when = new Date(Date.now() - ageMs);
  utimesSync(file, when, when);
  utimesSync(lock, when, when);
};
const owner = (pid: number, host = localLockHost()) => ({
  pid,
  processStart: null,
  host,
  nonce: "n",
});

test("stack: a live writer holding the stack makes a second command busy (exit 4); a dead writer's lock is reclaimed", async () => {
  const forge = setup("github");
  await plan(forge);
  const lock = lockOf(forge);
  holdLock(lock, owner(process.pid));
  const busy = await run(["stack", "sync", "--local", "--json"], forge.cwd);
  expect(busy.code).toBe(4);
  expect(busy.json()).toMatchObject({
    code: "busy",
    data: { pid: process.pid },
  });
  // A pid that no longer exists, same machine identity.
  const dead = spawnSync(process.execPath, ["-e", "process.pid"], {
    encoding: "utf8",
  }).pid;
  rmSync(lock, { recursive: true, force: true });
  holdLock(lock, owner(dead));
  const reclaimed = await run(["stack", "sync", "--local", "--json"], forge.cwd);
  expect(reclaimed.code, reclaimed.stderr + reclaimed.stdout).toBe(0);
  expect(existsSync(lock)).toBe(false);
});

test("stack lock: a foreign-identity holder is never judged by local pids (busy while it heartbeats, reclaimed once its heartbeat is stale); an owner-less lock is reclaimed only after a short age", async () => {
  const forge = setup("github");
  await plan(forge);
  const lock = lockOf(forge);
  const dead = spawnSync(process.execPath, ["-e", "process.pid"], {
    encoding: "utf8",
  }).pid;
  // Same pid that is dead here, but from another host / pid namespace: not ours to judge.
  holdLock(lock, owner(dead, "other-host#1:boot"));
  expect((await run(["stack", "sync", "--local", "--json"], forge.cwd)).code).toBe(4);
  rmSync(lock, { recursive: true, force: true });
  holdLock(lock, owner(dead, "other-host#1:boot"), 3 * 60_000);
  expect((await run(["stack", "sync", "--local", "--json"], forge.cwd)).code).toBe(0);
  // Owner-less: an mkdir that never wrote its owner. Fresh: busy; old: debris.
  mkdirSync(lock);
  expect((await run(["stack", "sync", "--local", "--json"], forge.cwd)).code).toBe(4);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  expect((await run(["stack", "sync", "--local", "--json"], forge.cwd)).code).toBe(0);
  expect(existsSync(lock)).toBe(false);
});

test("stack: concurrent land runs on one stack are serialized: one lands, the other is busy", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  await verdict(forge, "feature/b");
  // The fake sleep yields, so the first land holds the lock while it waits for CI.
  forgeDeps.sleep = () => new Promise((resolve) => setTimeout(resolve, 2_500));
  const [first, second] = await Promise.all([
    run(["stack", "land", "--max", "2", "--json"], forge.cwd),
    new Promise((resolve) => setTimeout(resolve, 50)).then(() =>
      run(["stack", "land", "--json"], forge.cwd),
    ),
  ]);
  expect([first.code, second.code].toSorted((a, b) => a - b)).toEqual([0, 4]);
  expect(forge.writes.filter((write) => write.startsWith("merge"))).toEqual([
    "merge 11",
    "merge 12",
  ]);
});

test("stack: the stack lives under the git common dir and survives removing the worktree it was planned in", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  const linked = path.join(forge.root, "linked");
  forge.git("switch", "-q", "main");
  forge.git("worktree", "add", "-q", linked, "feature/b");
  const planned = await run(["stack", "plan", "--json"], linked);
  expect(planned.code, planned.stderr).toBe(0);
  forge.git("worktree", "remove", "--force", linked);
  expect(existsSync(linked)).toBe(false);
  const common = forge.git("rev-parse", "--path-format=absolute", "--git-common-dir");
  expect(existsSync(path.join(common, "workit", "stacks", stackFileName("feature/a")))).toBe(true);
  const status = await run(["stack", "status", "--name", "feature/a", "--json"], forge.cwd);
  expect(status.code, status.stderr).toBe(0);
  expect(status.json().data.branches.map((row: { branch: string }) => row.branch)).toEqual([
    "feature/a",
    "feature/b",
  ]);
});

test("stack status: all merged reads COMPLETE", async () => {
  const forge = setup("gitlab", undefined, ["feature/a"]);
  await run(["stack", "plan", "feature/a", "--json"], forge.cwd);
  forge.mergeExternally(11);
  const status = await run(["stack", "status", "--json"], forge.cwd);
  expect(status.json().data).toMatchObject({ verdict: "COMPLETE" });
});

test("stack: usage errors exit 2", async () => {
  const forge = setup("github");
  expect((await run(["stack"], forge.cwd)).code).toBe(2);
  expect((await run(["stack", "frob"], forge.cwd)).code).toBe(2);
  expect((await run(["stack", "land", "--max", "0"], forge.cwd)).code).toBe(2);
  expect((await run(["stack", "land", "--method", "octopus"], forge.cwd)).code).toBe(2);
  expect((await run(["stack", "status", "extra"], forge.cwd)).code).toBe(2);
  expect((await run(["stack", "plan", "feature/a", "feature/a"], forge.cwd)).code).toBe(2);
  const missing = await run(["stack", "status", "--json"], forge.cwd);
  expect(missing.json()).toMatchObject({ code: "not_found" });
  const help = await run(["help", "stack"], forge.cwd);
  expect(help.stdout).toContain("usage: workit stack plan");
});

// ---------------------------------------------------------------------------
// review fixes: content safety, PR binding, parent rewrites, mutants

const onBranch = (forge: StackForge, branch: string, fn: () => void) => {
  forge.git("switch", "-q", branch);
  try {
    fn();
  } finally {
    forge.git("switch", "-q", "-");
  }
};

test("stack sync: a branch with a merge commit (an evil merge resolution) is refused before any rebase; nothing moves", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  onBranch(forge, "feature/b", () => {
    forge.git("switch", "-q", "-c", "side", "feature/a");
    writeFileSync(path.join(forge.cwd, "side.txt"), "side\n");
    forge.git("add", "-A");
    forge.git("commit", "-q", "-m", "feat: side");
    forge.git("switch", "-q", "feature/b");
    forge.git("merge", "-q", "--no-ff", "--no-commit", "side");
    writeFileSync(path.join(forge.cwd, "resolution.txt"), "only in the merge\n");
    forge.git("add", "-A");
    forge.git("commit", "-q", "-m", "merge side");
  });
  forge.git("push", "-q", forge.bare, "feature/b");
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  const localB = forge.git("rev-parse", "feature/b");
  forge.mergeExternally(11);
  const result = await run(["stack", "sync", "--json"], forge.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("merge_commits");
  expect(result.json().unblock).toContain("--rebase-merges");
  expect(forge.git("rev-parse", "feature/b")).toBe(localB);
  expect(forge.tip("feature/b")).toBe(localB);
  expect(forge.writes.filter((write) => write.startsWith("retarget"))).toEqual([]);
});

test("stack sync: a commit dropped as already applied is content_changed: the rebased branch stays local, nothing is pushed", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  const remoteB = forge.tip("feature/b");
  // The trunk already holds feature/b's first commit (cherry-picked by someone).
  forge.commitElsewhere("main", "b.txt", "b draft\n");
  const result = await run(["stack", "sync", "--json"], forge.cwd);
  expect(result.code, result.stdout).toBe(3);
  expect(result.json()).toMatchObject({
    code: "blocked",
    data: { reason: "content_changed", branch: "feature/b", dropped: 1 },
  });
  expect(result.json().data.before.commits).toBe(2);
  expect(result.json().data.after.commits).toBe(1);
  expect(forge.tip("feature/b")).toBe(remoteB);
  expect(forge.git("rev-parse", "feature/b")).not.toBe(remoteB);
  expect(rows(forge.cwd, "push.verified").map((row) => row.branch)).toEqual(["feature/a"]);
});

for (const where of ["checked out", "checked out nowhere"])
  test.skipIf(process.platform === "win32")(
    `stack sync: given a content_changed branch that is ${where}, then the printed undo takes it back to its old tip, and after one more commit it refuses and keeps that commit`,
    async () => {
      const forge = setup("github", undefined, ["feature/a", "feature/b"]);
      await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
      const old = forge.git("rev-parse", "feature/b");
      forge.git("switch", "-q", where === "checked out" ? "feature/b" : "main");
      forge.commitElsewhere("main", "b.txt", "b draft\n");
      const refused = await run(["stack", "sync", "--json"], forge.cwd);
      expect(refused.json().data).toMatchObject({ reason: "content_changed" });
      const undo = /^to undo: (.+)$/mu.exec(refused.json().unblock)?.[1] ?? "";
      expect(undo).not.toBe("");
      const paste = () =>
        spawnSync("sh", ["-c", undo], { cwd: "/", encoding: "utf8", timeout: 30_000 });
      const moved = forge.git("rev-parse", "feature/b");
      forge.git("switch", "-q", "feature/b");
      writeFileSync(path.join(forge.cwd, "later.txt"), "later\n");
      forge.git("add", "-A");
      forge.git("commit", "-q", "-m", "feat: later");
      const later = forge.git("rev-parse", "feature/b");
      if (where !== "checked out") forge.git("switch", "-q", "main");
      expect(paste().status).not.toBe(0);
      expect(forge.git("rev-parse", "feature/b")).toBe(later);
      expect(forge.git("status", "--porcelain")).toBe("");

      forge.git(
        ...(where === "checked out"
          ? ["reset", "-q", "--hard", moved]
          : ["branch", "-f", "feature/b", moved]),
      );
      const undone = paste();
      expect(undone.status, undone.stderr).toBe(0);
      expect(forge.git("rev-parse", "feature/b")).toBe(old);
      expect(forge.git("status", "--porcelain")).toBe("");
    },
  );

test("stack sync: a dirty checkout that has a stack branch checked out is refused; branches nobody has checked out restack in temporary worktrees", async () => {
  const forge = setup("github");
  await plan(forge);
  forge.mergeExternally(11);
  writeFileSync(path.join(forge.cwd, "README.md"), "local edit\n");
  const d = forge.git("rev-parse", "feature/d");
  const result = await run(["stack", "sync", "--json"], forge.cwd);
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({
    code: "blocked",
    data: { branch: "feature/d" },
  });
  expect(result.json().error).toContain("dirty_worktree");
  expect(forge.git("rev-parse", "feature/d")).toBe(d);
  expect(readFileSync(path.join(forge.cwd, "README.md"), "utf8")).toBe("local edit\n");
  forge.git("fetch", "-q", "origin");
  expect(isAncestor(forge.cwd, "origin/main", "feature/b")).toBe(true);
  expect(forge.git("worktree", "list").split("\n")).toHaveLength(1);
});

test("stack land/status: a stack whose PR number now belongs to another branch is refused (pr_mismatch), and a stack planned on another repo is blocked (repo_mismatch)", async () => {
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  const read = readStack(forge.cwd, "feature/a");
  if (!read.ok || !read.data) throw new Error("no stack");
  const stack = read.data;
  stack.branches[0].pr = 13;
  writeStack(forge.cwd, stack);
  const status = await run(["stack", "status", "--json"], forge.cwd);
  expect(status.json().data).toMatchObject({ verdict: "WAITING" });
  expect(status.json().data.reason).toContain("pr_mismatch");
  const land = await run(["stack", "land", "--json"], forge.cwd);
  expect(land.code).toBe(3);
  expect(land.json().error).toContain("pr_mismatch");
  expect(forge.writes).toEqual([]);

  stack.branches[0].pr = 11;
  stack.repo = "o/other";
  writeStack(forge.cwd, stack);
  const other = await run(["stack", "land", "--json"], forge.cwd);
  expect(other.code).toBe(3);
  expect(other.json().error).toContain("repo_mismatch");
  expect(forge.writes).toEqual([]);
});

test("stack land: the owner/project binding is re-checked: a same-named PR the lookup does not return is not landed", async () => {
  const forge = setup("github", undefined, ["feature/a"]);
  await run(["stack", "plan", "feature/a", "--json"], forge.cwd);
  await verdict(forge, "feature/a");
  // The forge now reports another PR as feature/a's (e.g. reopened elsewhere).
  forge.prs.set(99, {
    number: 99,
    branch: "feature/a",
    base: "main",
    state: "open",
  });
  (forge.prs.get(11) as { state: string }).state = "closed";
  const dry = await run(["stack", "land", "--dry-run", "--json"], forge.cwd);
  expect(dry.json().data.stoppedAt).toMatchObject({ pr: 11 });
  expect(["pr_mismatch", "pr_closed"]).toContain(dry.json().data.stoppedAt.reason);
  (forge.prs.get(11) as { state: string }).state = "open";
  const land = await run(["stack", "land", "--dry-run", "--json"], forge.cwd);
  expect(land.json().data.stoppedAt).toMatchObject({
    pr: 11,
    reason: "pr_mismatch",
  });
});

test("stack plan: a parent rewritten under its child keeps the recorded base, so sync replays only the child's commits; a fresh plan over a rewritten parent is refused with the exact rebase", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  const oldA = forge.git("rev-parse", "feature/a");
  onBranch(forge, "feature/a", () => {
    writeFileSync(path.join(forge.cwd, "a.txt"), "a amended\n");
    forge.git("commit", "-q", "-a", "--amend", "--no-edit");
  });
  // Re-plan keeps lastParentHead = the old feature/a tip (still in feature/b).
  const replanned = await run(["stack", "plan", "--name", "feature/a", "--json"], forge.cwd);
  expect(replanned.code, replanned.stderr).toBe(0);
  expect(replanned.json().data.stack.branches[1]).toMatchObject({
    branch: "feature/b",
    lastParentHead: oldA,
  });
  const synced = await run(["stack", "sync", "--local", "--json"], forge.cwd);
  expect(synced.code, synced.stderr + synced.stdout).toBe(0);
  expect(isAncestor(forge.cwd, "feature/a", "feature/b")).toBe(true);
  expect(forge.git("rev-list", "--count", "feature/a..feature/b")).toBe("2");
  expect(forge.git("show", "feature/b:a.txt")).toBe("a amended");

  // A fresh plan (no record) over a rewritten parent refuses to guess.
  const fresh = setup("github", undefined, ["feature/a", "feature/b"]);
  const freshOld = fresh.git("rev-parse", "feature/a");
  onBranch(fresh, "feature/a", () => {
    writeFileSync(path.join(fresh.cwd, "a.txt"), "a amended\n");
    fresh.git("commit", "-q", "-a", "--amend", "--no-edit");
  });
  const refused = await run(["stack", "plan", "feature/a", "feature/b", "--json"], fresh.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("parent_rewritten");
  expect(refused.json().unblock).toContain(`git rebase --onto feature/a ${freshOld} feature/b`);
});

test("stack: an empty branch is not merged, and a recorded merge is re-checked by a re-plan", async () => {
  const forge = setup("github", undefined, ["feature/a"]);
  forge.git("branch", "feature/empty", "main");
  const planned = await run(["stack", "plan", "--name", "e", "feature/empty", "--json"], forge.cwd);
  expect(planned.code, planned.stderr).toBe(0);
  const synced = await run(["stack", "sync", "--name", "e", "--local", "--json"], forge.cwd);
  expect(synced.json().data.merged).toEqual([]);

  await run(["stack", "plan", "feature/a", "--json"], forge.cwd);
  const read = readStack(forge.cwd, "feature/a");
  if (!read.ok || !read.data) throw new Error("no stack");
  read.data.branches[0].merged = { pr: 11, mergeSha: null, at: "x" };
  writeStack(forge.cwd, read.data);
  const replanned = await run(["stack", "plan", "--name", "feature/a", "--json"], forge.cwd);
  expect(replanned.json().data.stack.branches[0].merged).toBeNull();
  expect(replanned.json().data.notes.join("\n")).toContain("recorded as merged but is not");
});

test("verdict carry: only CLI-observed, patch-equal restack rows carry; an agent-asserted row is ignored", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"], "ts");
  await verdict(forge, "feature/b");
  const b1 = forge.git("rev-parse", "feature/b");
  const a1 = forge.git("rev-parse", "feature/a");
  // The parent moves and b is restacked onto it, its own files unchanged:
  // the trunk-relative diff differs, so only a restack row can carry.
  onBranch(forge, "feature/a", () => {
    writeFileSync(path.join(forge.cwd, "a2.ts"), "export const a2 = 1;\n");
    forge.git("add", "a2.ts");
    forge.git("commit", "-q", "-m", "a2");
  });
  const a2 = forge.git("rev-parse", "feature/a");
  onBranch(forge, "feature/b", () => forge.git("rebase", "-q", "feature/a"));
  const b2 = forge.git("rev-parse", "feature/b");
  const link = {
    branch: "feature/b",
    fromHead: b1,
    head: b2,
    fromBase: a1,
    toBase: a2,
    patchEqual: true,
  };
  const actor = { host: "cli", session: "agent-x", agentId: null };
  const asserted = appendRow(forge.cwd, {
    type: "stack.restacked",
    actor,
    ...link,
  } as never);
  expect(asserted.ok).toBe(true);
  const check = async () =>
    (await run(["ledger", "check", "--branch", "feature/b", "--json"], forge.cwd)).json().data;
  expect(await check()).toMatchObject({ accepted: { accepted: false } });
  appendObserved(forge.cwd, {
    type: "stack.restacked",
    actor,
    ...link,
    patchEqual: false,
  });
  expect(await check()).toMatchObject({ accepted: { accepted: false } });
  // Positive control: the same link observed as patch-equal does carry.
  appendObserved(forge.cwd, { type: "stack.restacked", actor, ...link });
  expect(await check()).toMatchObject({
    current: { basis: "carried" },
    accepted: { accepted: true },
  });
});

test("stack sync: a whitespace-only change since the verdict (equal patch-id, different exact diff) is pushed as rebased, but its verdict does not carry", async () => {
  // A code file: across the parent's squash merge no edit counts as cosmetic (#334).
  const forge = setup("github", undefined, ["feature/a", "feature/b"], "ts");
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  await verdict(forge, "feature/b");
  onBranch(forge, "feature/b", () => {
    writeFileSync(path.join(forge.cwd, "b.ts"), "b \n");
    forge.git("commit", "-q", "-a", "--amend", "--no-edit");
  });
  forge.mergeExternally(11);
  const synced = await run(["stack", "sync", "--json"], forge.cwd);
  expect(synced.code, synced.stderr + synced.stdout).toBe(0);
  const restacked = rows(forge.cwd, "stack.restacked").find((row) => row.branch === "feature/b");
  expect(restacked).toMatchObject({ patchEqual: false, forced: false });
  const check = await run(["ledger", "check", "--branch", "feature/b", "--json"], forge.cwd);
  expect(check.json().data).toMatchObject({ accepted: { accepted: false } });
});

test("stack sync: commits added on a child since the last sync are rebased with it after the parent's squash merge, without --force", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  onBranch(forge, "feature/b", () => {
    writeFileSync(path.join(forge.cwd, "b2.txt"), "more\n");
    forge.git("add", "-A");
    forge.git("commit", "-q", "-m", "feat: b more");
  });
  forge.mergeExternally(11);
  const synced = await run(["stack", "sync", "--json"], forge.cwd);
  expect(synced.code, synced.stderr + synced.stdout).toBe(0);
  expect(
    isAncestor(forge.bare, forge.tip("main") as string, forge.tip("feature/b") as string),
  ).toBe(true);
  expect(forge.git("show", "feature/b:b2.txt")).toBe("more");
  expect(forge.git("rev-list", "--count", "main..feature/b").length).toBeGreaterThan(0);
  expect(forge.tip("feature/b")).toBe(forge.git("rev-parse", "feature/b"));
});

test("stack plan: a parent rewritten under its child is detected without a reflog (expired / fresh clone)", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  const oldA = forge.git("rev-parse", "feature/a");
  onBranch(forge, "feature/a", () => {
    writeFileSync(path.join(forge.cwd, "a.txt"), "a amended\n");
    forge.git("commit", "-q", "-a", "--amend", "--no-edit");
  });
  forge.git("reflog", "expire", "--expire=now", "--all");
  expect(forge.git("reflog", "show", "feature/a")).toBe("");
  const refused = await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("parent_rewritten");
  expect(refused.json().unblock).toContain(`git rebase --onto feature/a ${oldA} feature/b`);
});

test("stack lock: a live holder on this machine is never stale, however old its heartbeat", async () => {
  const forge = setup("github");
  await plan(forge);
  const lock = lockOf(forge);
  holdLock(lock, { ...owner(process.pid), processStart: processStartOf(process.pid) }, 10 * 60_000);
  const busy = await run(["stack", "sync", "--local", "--json"], forge.cwd);
  expect(busy.code).toBe(4);
  expect(existsSync(lock)).toBe(true);
});

const hook = (forge: StackForge, name: string, seconds: number) =>
  writeFileSync(path.join(forge.hooks, name), `#!/bin/sh\nsleep ${seconds}\n`, {
    mode: 0o755,
  });

test("stack sync: while another process is inside a slow rebase (post-rewrite hook), a second sync is busy", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  forge.commitElsewhere("main", "other.txt", "x\n");
  hook(forge, "post-rewrite", 6);
  const lock = lockOf(forge);
  const child = Bun.spawn(["bun", MAIN, "--cwd", forge.cwd, "stack", "sync", "--local", "--json"], {
    env: { ...process.env, WORKIT_CONFIG: configDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (let waited = 0; !existsSync(lock) && waited < 30_000; waited += 100)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const second = await run(["stack", "sync", "--local", "--json"], forge.cwd);
  expect(second.code, second.stdout).toBe(4);
  expect(await child.exited).toBe(0);
});

test("stack sync: a rebase that outlives the bound reports timed_out, not a conflict", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  forge.commitElsewhere("main", "other.txt", "x\n");
  hook(forge, "post-rewrite", 5);
  stackDeps.rebaseTimeoutMs = 1_000;
  const result = await run(["stack", "sync", "--local", "--json"], forge.cwd);
  expect(result.code).toBe(1);
  expect(result.json()).toMatchObject({
    code: "failed",
    data: { reason: "timed_out" },
  });
  expect(result.json().error).toContain("timed_out");
  expect(result.json().data.conflict).toBeUndefined();
});

test("stack file names are portable: case-distinct names never collide and reserved device names are never a file name", () => {
  expect(stackFileName("Feature/A")).not.toBe(stackFileName("feature/a"));
  expect(stackFileName("Feature/A").toLowerCase()).not.toBe(
    stackFileName("feature/a").toLowerCase(),
  );
  expect(stackFileName("CON")).toMatch(/^con-[0-9a-f]{12}\.json$/u);
  expect(stackFileName("a:b*c?")).toMatch(/^a_b_c_-[0-9a-f]{12}\.json$/u);
});

// ---------------------------------------------------------------------------
// stack-wide verdicts (#334, decision mvk5q3io): one verifier at the top of a
// stack covers each lower PR whose own commits it judged unchanged.

const STACK3 = ["feature/a", "feature/b", "feature/c"];

test("stack land: given a 3-PR stack verified only at the top, when landing, then each lower PR is accepted by the top verdict and all three land", async () => {
  const forge = setup("github", undefined, STACK3, "ts");
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  const top = await verdict(forge, "feature/c");
  expect(top.code, top.stderr + top.stdout).toBe(0);
  const topId = top.json().data.id as string;
  const status = await run(["stack", "status", "--json"], forge.cwd);
  expect(status.json().data.verdict).toBe("READY");
  expect(status.json().data.branches[0].verdict).toMatchObject({
    satisfied: true,
    verdictId: topId,
    cover: { branch: "feature/c", verdictId: topId },
  });
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data.landed.map((item: { pr: number }) => item.pr)).toEqual([11, 12, 13]);
  // Each lower merge names the covering verdict.
  expect(
    rows(forge.cwd, "pr.merged")
      .filter((row) => row.pr !== 13)
      .map((row) => row.verdictId),
  ).toEqual([topId, topId]);
});

test("stack land: given the middle PR got a code change after the top verdict, then the pre-flight names the middle PR and nothing lands", async () => {
  const forge = setup("github", undefined, STACK3, "ts");
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  expect((await verdict(forge, "feature/c")).code).toBe(0);
  forge.git("switch", "-q", "feature/b");
  writeFileSync(path.join(forge.cwd, "b.ts"), "export const b = 2;\n");
  forge.git("commit", "-qam", "fix: b");
  forge.git("switch", "-q", "feature/c");
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data).toMatchObject({
    landed: [],
    stoppedAt: { pr: 12, branch: "feature/b" },
  });
  expect(forge.writes).toEqual([]);
  expect(result.json().data.stoppedAt.reason).toMatch(/no_verdict|needs_verdict/u);
});

test("pr merge: given a lower PR of a stack verified at the top, then pr status and pr merge accept it and name the covering verdict", async () => {
  const forge = setup("github", undefined, STACK3, "ts");
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  const topId = (await verdict(forge, "feature/c")).json().data.id as string;
  forge.git("switch", "-q", "feature/a");
  const status = await run(["pr", "status", "--pr", "11", "--json"], forge.cwd);
  expect(status.json().data.verdict).toMatchObject({
    accepted: true,
    verdictId: topId,
    cover: { branch: "feature/c", verdictId: topId },
  });
  const merged = await run(["pr", "merge", "--pr", "11", "--keep-branch", "--json"], forge.cwd);
  expect(merged.code, merged.stderr + merged.stdout).toBe(0);
  expect(merged.json().data.verdict).toMatchObject({
    accepted: true,
    verdictId: topId,
  });
});

// ---------------------------------------------------------------------------
// #731: the `pr merge` gate on every land: --allow-failing waivers and the
// bounded re-read of an UNKNOWN mergeability

/**
 * The forge's runner, with every open PR's status read rewritten: a failing
 * `codeql` check (optional unless `required`; on the PRs in `only` when set),
 * and mergeability UNKNOWN while `unknown()` holds.
 */
const gateForge = (
  forge: StackForge,
  options: {
    codeql?: "optional" | "required";
    only?: readonly number[];
    unknown?: () => boolean;
  },
) => {
  const inner = forge.runner;
  forge.runner = (bin, args, runOptions) => {
    const result = inner(bin, args, runOptions);
    let doc: {
      data?: {
        repository?: {
          pullRequest?: {
            number: number;
            state: string;
            mergeable: string;
            mergeStateStatus: string;
            commits: {
              nodes: Array<{
                commit: { statusCheckRollup: { contexts: { nodes: unknown[] } } };
              }>;
            };
          } | null;
        };
      };
    };
    try {
      doc = JSON.parse(result.stdout) as typeof doc;
    } catch {
      return result;
    }
    const pr = doc.data?.repository?.pullRequest;
    if (!pr || pr.state !== "OPEN") return result;
    if (options.codeql && (!options.only || options.only.includes(pr.number))) {
      pr.commits.nodes[0]?.commit.statusCheckRollup.contexts.nodes.push({
        __typename: "CheckRun",
        name: "codeql",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: null,
        databaseId: 2,
        checkSuite: null,
        isRequired: options.codeql === "required",
      });
      pr.mergeStateStatus = "UNSTABLE";
    }
    if (options.unknown?.()) {
      pr.mergeable = "UNKNOWN";
      pr.mergeStateStatus = "UNKNOWN";
    }
    return { ...result, stdout: JSON.stringify(doc) };
  };
  Object.assign(forgeDeps, { runner: forge.runner });
};

test("stack land (#731): given PRs with a failing optional check, without a waiver it stops at not_ready; with --allow-failing --reason each PR merges and records its own waiver row", async () => {
  mergeGateDeps.sleep = () => {};
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  await verdict(forge, "feature/b");
  gateForge(forge, { codeql: "optional" });

  const refused = await run(["stack", "land", "--json"], forge.cwd);
  expect(refused.json().data.landed).toEqual([]);
  expect(refused.json().data.stoppedAt).toMatchObject({ pr: 11, reason: "not_ready" });
  expect(forge.writes).toEqual([]);

  const needsReason = await run(["stack", "land", "--allow-failing", "codeql"], forge.cwd);
  expect(needsReason.code).toBe(2);
  expect(needsReason.stderr).toContain("--allow-failing needs --reason");

  const dry = await run(
    [
      "stack",
      "land",
      "--dry-run",
      "--max",
      "2",
      "--allow-failing",
      "codeql",
      "--reason",
      "advisory",
      "--json",
    ],
    forge.cwd,
  );
  expect(dry.code, dry.stderr + dry.stdout).toBe(0);
  expect(dry.json().data.wouldLand.map((item: { pr: number }) => item.pr)).toEqual([11, 12]);
  expect(rows(forge.cwd, "merge.waived")).toEqual([]);

  const landed = await run(
    [
      "stack",
      "land",
      "--max",
      "2",
      "--allow-failing",
      "codeql",
      "--reason",
      "user decided: CodeQL is advisory here",
      "--json",
    ],
    forge.cwd,
  );
  expect(landed.code, landed.stderr + landed.stdout).toBe(0);
  const data = landed.json().data;
  expect(data.landed.map((item: { pr: number }) => item.pr)).toEqual([11, 12]);
  expect(forge.writes.filter((write) => write.startsWith("merge"))).toEqual([
    "merge 11",
    "merge 12",
  ]);
  const waived = rows(forge.cwd, "merge.waived");
  expect(waived.map((row) => row.pr)).toEqual([11, 12]);
  for (const row of waived)
    expect(row).toMatchObject({
      check: "codeql",
      reason: "user decided: CodeQL is advisory here",
      actor: expect.objectContaining({ session: "lander-1" }),
    });
  expect(data.landed.map((item: { waived: unknown }) => item.waived)).toEqual([
    [{ check: "codeql", recorded: String(waived[0]?.id) }],
    [{ check: "codeql", recorded: String(waived[1]?.id) }],
  ]);
});

test("stack land (#731): given a required failing check, --allow-failing naming it is refused naming the check, and nothing merges", async () => {
  mergeGateDeps.sleep = () => {};
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  gateForge(forge, { codeql: "required" });
  const result = await run(
    ["stack", "land", "--allow-failing", "codeql", "--reason", "r", "--json"],
    forge.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("waiver_refused: codeql (required by branch protection)");
  expect(result.json().data.land.landed).toEqual([]);
  expect(forge.writes).toEqual([]);
  expect(rows(forge.cwd, "merge.waived")).toEqual([]);
});

test("stack land (#731): given a PR reading UNKNOWN then MERGEABLE, then it re-reads after a short wait and lands", async () => {
  // The forge settles after the gate's first wait.
  const waited: number[] = [];
  mergeGateDeps.sleep = (ms) => void waited.push(ms);
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  gateForge(forge, { unknown: () => waited.length === 0 });
  const result = await run(["stack", "land", "--max", "1", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data.landed.map((item: { pr: number }) => item.pr)).toEqual([11]);
  expect(waited).toEqual([500]);
  expect(forge.writes).toContain("merge 11");
});

test("stack land (#731): given a persistent UNKNOWN, then it stops at the deadline with wait-forge and nothing merges", async () => {
  const waited: number[] = [];
  mergeGateDeps.sleep = (ms) => void waited.push(ms);
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  gateForge(forge, { unknown: () => true });
  const result = await run(["stack", "land", "--max", "1", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(waited).toEqual([500, 1000, 2000]);
  expect(result.json().data.landed).toEqual([]);
  expect(result.json().data.stoppedAt).toMatchObject({
    pr: 11,
    reason: "not_ready",
    babysit: "wait-forge",
  });
  expect(result.json().data.stoppedAt.detail).toContain("mergeability_unknown");
  expect(result.json().data.stoppedAt.unblock).toContain("still computing mergeability");
  expect(forge.writes).toEqual([]);
});

test("stack land (#731): given another author's PR with a failing optional check, --allow-failing without --others-pr stops at merge_refused and records no waiver row", async () => {
  mergeGateDeps.sleep = () => {};
  const forge = setup("github");
  await plan(forge);
  await verdict(forge, "feature/a");
  othersPrs(forge);
  gateForge(forge, { codeql: "optional" });
  const result = await run(
    ["stack", "land", "--allow-failing", "codeql", "--reason", "advisory", "--json"],
    forge.cwd,
  );
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.json().data.landed).toEqual([]);
  expect(result.json().data.stoppedAt).toMatchObject({ pr: 11, reason: "merge_refused" });
  expect(result.json().data.stoppedAt.detail).toContain("others_pr");
  expect(forge.writes).toEqual([]);
  expect(rows(forge.cwd, "merge.waived")).toEqual([]);
});

// ---------------------------------------------------------------------------
// #739: the pre-flight judges every PR before anything merges; the waiver
// applies per PR

const PreflightRow = (entry: { pr: number; refused: { reason: string } | null }) => [
  entry.pr,
  entry.refused?.reason ?? "ok",
];

test("stack land (#739): given a 3-PR stack whose PR 3 has a failing required check named in --allow-failing, then nothing merges and the error names PR 3 and the check", async () => {
  mergeGateDeps.sleep = () => {};
  const forge = setup("github", undefined, STACK3);
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  for (const branch of STACK3) expect((await verdict(forge, branch)).code).toBe(0);
  gateForge(forge, { codeql: "required", only: [13] });
  const result = await run(
    ["stack", "land", "--allow-failing", "codeql", "--reason", "advisory", "--json"],
    forge.cwd,
  );
  expect(result.code).toBe(3);
  expect(result.json().error).toContain(
    "PR #13 (feature/c) waiver_refused: codeql (required by branch protection)",
  );
  const land = result.json().data.land;
  expect(land.landed).toEqual([]);
  expect(land.preflight.map(PreflightRow)).toEqual([
    [11, "ok"],
    [12, "ok"],
    [13, "waiver_refused"],
  ]);
  expect(forge.writes).toEqual([]);
  expect(rows(forge.cwd, "merge.waived")).toEqual([]);
});

/** PR 12 without a verdict (its branch changed after the top verdict), PR 13 another author's. */
const twoRefusals = async () => {
  const forge = setup("github", undefined, STACK3);
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  expect((await verdict(forge, "feature/a")).code).toBe(0);
  expect((await verdict(forge, "feature/c")).code).toBe(0);
  forge.git("switch", "-q", "feature/b");
  writeFileSync(path.join(forge.cwd, "b.txt"), "b changed\n");
  forge.git("commit", "-qam", "fix: b");
  forge.git("switch", "-q", "feature/c");
  othersPrs(forge, [13]);
  return forge;
};

test("stack land (#739): given PR 2 without a verdict and PR 3 another author's PR without --others-pr, then nothing merges and both are named with their reasons", async () => {
  const forge = await twoRefusals();
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const data = result.json().data;
  expect(data.landed).toEqual([]);
  expect(data.stoppedAt).toMatchObject({ pr: 12 });
  expect(data.preflight.map(PreflightRow)).toEqual([
    [11, "ok"],
    [12, expect.stringMatching(/^(no_verdict|needs_verdict)$/u)],
    [13, "merge_refused"],
  ]);
  expect(data.preflight[2].refused.detail).toContain("others_pr: PR #13 is by someone-else");
  expect(forge.writes).toEqual([]);

  const human = await run(["stack", "land"], forge.cwd);
  expect(human.code).toBe(0);
  expect(human.stdout).toContain("landed nothing");
  expect(human.stdout).toContain("pre-flight refused 2 of 3 PRs; nothing merged:");
  expect(human.stdout).toMatch(/PR #12 \(feature\/b\): (no|needs)_verdict - /u);
  expect(human.stdout).toContain("PR #13 (feature/c): merge_refused - others_pr:");
  expect(forge.writes).toEqual([]);
});

test("stack land (#739): --dry-run prints the same pre-flight verdicts and records nothing", async () => {
  const forge = await twoRefusals();
  const ledgerBefore = readLedger(forge.cwd);
  const dry = await run(["stack", "land", "--dry-run", "--json"], forge.cwd);
  expect(dry.code, dry.stderr + dry.stdout).toBe(0);
  const humanDry = await run(["stack", "land", "--dry-run"], forge.cwd);
  const ledgerAfter = readLedger(forge.cwd);
  expect(ledgerAfter.ok && ledgerAfter.value.rows.length).toBe(
    ledgerBefore.ok && ledgerBefore.value.rows.length,
  );
  const real = await run(["stack", "land", "--json"], forge.cwd);
  expect(dry.json().data.wouldLand).toEqual([]);
  expect(dry.json().data.preflight).toEqual(real.json().data.preflight);
  expect(dry.json().data.preflight.map(PreflightRow)).toEqual([
    [11, "ok"],
    [12, expect.stringMatching(/_verdict$/u)],
    [13, "merge_refused"],
  ]);
  const humanReal = await run(["stack", "land"], forge.cwd);
  const refusals = (text: string) => text.split("\n").filter((line) => line.startsWith("  "));
  expect(refusals(humanDry.stdout).length).toBeGreaterThan(0);
  expect(refusals(humanDry.stdout)).toEqual(refusals(humanReal.stdout));
  expect(humanDry.stdout).toContain("would land nothing");
  expect(forge.writes).toEqual([]);
});

test("stack land (#739): given --allow-failing codeql where only PR 2 runs codeql (failing, optional), then all PRs land and only PR 2 records a waiver row", async () => {
  mergeGateDeps.sleep = () => {};
  const forge = setup("github", undefined, STACK3);
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  for (const branch of STACK3) expect((await verdict(forge, branch)).code).toBe(0);
  gateForge(forge, { codeql: "optional", only: [12] });
  const dry = await run(
    ["stack", "land", "--dry-run", "--allow-failing", "codeql", "--reason", "advisory", "--json"],
    forge.cwd,
  );
  expect(dry.code, dry.stderr + dry.stdout).toBe(0);
  expect(
    dry
      .json()
      .data.preflight.map((entry: { pr: number; waives: string[] }) => [entry.pr, entry.waives]),
  ).toEqual([
    [11, []],
    [12, ["codeql"]],
    [13, []],
  ]);
  const result = await run(
    ["stack", "land", "--allow-failing", "codeql", "--reason", "advisory", "--json"],
    forge.cwd,
  );
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const data = result.json().data;
  expect(data.landed.map((item: { pr: number }) => item.pr)).toEqual([11, 12, 13]);
  expect(data.complete).toBe(true);
  const waived = rows(forge.cwd, "merge.waived");
  expect(waived.map((row) => [row.pr, row.check])).toEqual([[12, "codeql"]]);
  expect(data.landed.map((item: { waived: unknown[] }) => item.waived.length)).toEqual([0, 1, 0]);
});

test("stack land (#739): given --allow-failing nope and no PR of the stack runs it, then unknown_check and nothing merges", async () => {
  mergeGateDeps.sleep = () => {};
  const forge = setup("github", undefined, STACK3);
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  for (const branch of STACK3) expect((await verdict(forge, branch)).code).toBe(0);
  gateForge(forge, { codeql: "optional", only: [12] });
  const result = await run(
    ["stack", "land", "--allow-failing", "nope", "--reason", "r", "--json"],
    forge.cwd,
  );
  expect(result.code).toBe(2);
  expect(result.json().error).toContain(
    'unknown_check: --allow-failing "nope" matches no check on any PR this land would merge (PR #11, PR #12, PR #13)',
  );
  expect(result.json().data.land.landed).toEqual([]);
  expect(forge.writes).toEqual([]);
  expect(rows(forge.cwd, "merge.waived")).toEqual([]);
});

test("stack land (#739): given PR 2's head moves after the pre-flight passed, then PR 1 merges, the land stops at PR 2 and the report names PR 1 as landed", async () => {
  const forge = setup("github", undefined, STACK3);
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  for (const branch of STACK3) expect((await verdict(forge, branch)).code).toBe(0);
  // A push to feature/b lands between the land's last read of PR 12 and its merge call.
  const inner = forge.runner;
  forge.runner = (bin, args, options) => {
    if (args.includes("repos/o/r/pulls/12/merge"))
      forge.commitElsewhere("feature/b", "race.txt", "race\n");
    return inner(bin, args, options);
  };
  Object.assign(forgeDeps, { runner: forge.runner });
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code).not.toBe(0);
  expect(result.json().error).toContain("landed before the stop: PR #11 (feature/a)");
  const land = result.json().data.land;
  expect(land.preflight.map(PreflightRow)).toEqual([
    [11, "ok"],
    [12, "ok"],
    [13, "ok"],
  ]);
  expect(land.landed.map((item: { pr: number }) => item.pr)).toEqual([11]);
  expect(land.stoppedAt).toMatchObject({
    pr: 12,
    branch: "feature/b",
    reason: "merge_refused",
  });
  expect(forge.writes.filter((write) => write.startsWith("merge"))).toEqual(["merge 11"]);
  expect(forge.prs.get(12)?.state).toBe("open");
});

// ---------------------------------------------------------------------------
// #752: a parent squash-merged with its branch kept, under a stack recorded
// without PR numbers (as `fanout worktree create` records it)

for (const kind of ["github", "gitlab"] as const)
  test(`stack status and sync (${kind}, #752): given a recorded stack without PR numbers whose parent PR squash-merged with its branch kept, then status reads the parent as landed (not no_pr) with the next step to sync the child onto main, and sync retargets the child PR to main and says so`, async () => {
    const forge = setup(kind, undefined, ["feature/a", "feature/b"]);
    const noun = kind === "github" ? "PR #" : "MR !";
    const recorded = recordStack(forge.cwd, {
      name: "wave/a",
      trunk: "main",
      branches: ["feature/a", "feature/b"],
    });
    expect(recorded.ok).toBe(true);
    forge.mergeExternally(11);

    const status = await run(["stack", "status", "--name", "wave/a", "--json"], forge.cwd);
    expect(status.code, status.stderr + status.stdout).toBe(0);
    const data = status.json().data;
    expect(data.verdict).toBe("ADVANCE");
    expect(data.branches[0]).toMatchObject({ branch: "feature/a", pr: 11, merged: true });
    expect(data.branches[1]).toMatchObject({ branch: "feature/b", pr: 12, prBase: "feature/a" });
    expect(data.reason).toBe(
      "feature/a landed on main; feature/b is not restacked or retargeted onto main yet",
    );
    expect(data.next).toBe(
      `workit stack sync  # sync the child onto main: restack feature/b and retarget ${noun}12`,
    );
    const human = await run(["stack", "status", "--name", "wave/a"], forge.cwd);
    expect(human.stdout).toContain(`1. feature/a ${noun}11 landed on main`);

    const sync = await run(["stack", "sync", "--name", "wave/a"], forge.cwd);
    expect(sync.code, sync.stderr + sync.stdout).toBe(0);
    expect(forge.prs.get(12)?.base).toBe("main");
    expect(forge.writes).toContain("retarget 12 main");
    expect(sync.stdout).toContain(`retargeted ${noun}12 feature/a -> main`);
    const stack = readStack(forge.cwd, "wave/a");
    expect(stack.ok && stack.data?.branches.map((entry) => entry.pr)).toEqual([11, 12]);
  });

test("stack sync (#752): a child branch without any PR is restacked onto main and the output says no PR was retargeted", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  forge.prs.delete(12);
  expect(
    recordStack(forge.cwd, { name: "wave/a", trunk: "main", branches: ["feature/a", "feature/b"] })
      .ok,
  ).toBe(true);
  forge.mergeExternally(11);
  const sync = await run(["stack", "sync", "--name", "wave/a"], forge.cwd);
  expect(sync.code, sync.stderr + sync.stdout).toBe(0);
  expect(sync.stdout).toContain("feature/b on main: restacked");
  expect(sync.stdout).toContain("no PR to retarget");
});

test("stack land (#939): given header-max-length 100 and PR 13's 96-char title, then the pre-flight refuses the 102-char squash header with a pr edit retry and nothing merges", async () => {
  const forge = setup("github", undefined, STACK3);
  await run(["stack", "plan", ...STACK3, "--json"], forge.cwd);
  for (const branch of STACK3) expect((await verdict(forge, branch)).code).toBe(0);
  writeFileSync(
    path.join(forge.cwd, ".commitlintrc.json"),
    JSON.stringify({ rules: { "header-max-length": [2, "always", 100] } }),
  );
  const long = `feat(x): ${"word ".repeat(16)}abcdefg`;
  expect(long).toHaveLength(96);
  const inner = forge.runner;
  forge.runner = (bin, args, options) => {
    const result = inner(bin, args, options);
    const pull = args.map((arg) => /^repos\/o\/r\/pulls\/(\d+)$/u.exec(arg)).find(Boolean);
    if (!pull) return result;
    try {
      const doc = JSON.parse(result.stdout) as Record<string, unknown>;
      return {
        ...result,
        stdout: JSON.stringify({ ...doc, title: pull[1] === "13" ? long : "feat: fits" }),
      };
    } catch {
      return result;
    }
  };
  Object.assign(forgeDeps, { runner: forge.runner });
  const result = await run(["stack", "land", "--json"], forge.cwd);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const data = result.json().data;
  expect(data.landed).toEqual([]);
  expect(data.preflight.map(PreflightRow)).toEqual([
    [11, "ok"],
    [12, "ok"],
    [13, "merge_refused"],
  ]);
  expect(data.preflight[2].refused.detail).toContain(
    `title_too_long: the squash commit header "${long} (#13)" is 102 characters`,
  );
  expect(data.preflight[2].refused.unblock).toMatch(/^workit pr edit --pr 13 --title '/u);
  expect(forge.writes).toEqual([]);
});

test("stack sync: a worktree whose directory is away stays registered while a decision keeps it, and on a dry run also without one", async () => {
  const forge = setup("github");
  await plan(forge);
  const away = `${forge.cwd}-away`;
  forge.git("worktree", "add", "-q", "--detach", away);
  mkdirSync(path.join(forge.cwd, ".git", "workit", "stacks", "worktrees"), { recursive: true });
  renameSync(away, `${away}.moved`);
  const registered = () => forge.git("worktree", "list", "--porcelain").includes("prunable");
  const sync = async (...more: string[]) => {
    const out = await run(["stack", "sync", "--local", ...more], forge.cwd);
    expect(out.code, out.stderr + out.stdout).toBe(0);
  };
  await sync("--dry-run");
  expect(registered()).toBe(true);
  const keep = await run(
    ["ledger", "decision", "k", "--why", "the user", "--keep", `worktree:${away}`, "--json"],
    forge.cwd,
  );
  await sync();
  expect(registered()).toBe(true);
  await run(
    ["ledger", "decision", "d", "--why", "the user", "--supersedes", keep.json().data.id],
    forge.cwd,
  );
  await sync();
  expect(registered()).toBe(false);
  rmSync(`${away}.moved`, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// audit S5: a plan never writes over what a land or sync recorded meanwhile

const entryOf = (forge: StackForge, branch: string) => {
  const read = readStack(forge.cwd, "feature/a");
  if (!read.ok || !read.data) throw new Error("no stack");
  const entry = read.data.branches.find((item) => item.branch === branch);
  if (!entry) throw new Error(`${branch} is not in the stack`);
  return entry;
};

const syncInChild = (forge: StackForge) =>
  spawnSync(
    "bun",
    [MAIN, "--cwd", forge.cwd, "stack", "sync", "--local", "--name", "feature/a", "--json"],
    {
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WORKIT_CONFIG: configDir },
    },
  );

/** From now on, the plan's first PR lookup finds PR 11 merged and a real `sync` process recording it. */
const syncDuringLookup = (forge: StackForge) => {
  let other: ReturnType<typeof syncInChild> | null = null;
  forgeDeps.runner = (bin, args, options) => {
    const result = forge.runner(bin, args, options);
    // The plan's first PR lookup: it has read the stack and not written it yet.
    if (!other && args.some((arg) => arg.includes("pullRequests(headRefName"))) {
      forge.mergeExternally(11);
      other = syncInChild(forge);
    }
    return result;
  };
  return () => {
    if (!other) throw new Error("the plan looked no PR up");
    return other;
  };
};

test("stack plan --name feature/a (S5): given another process syncs a landed slice while the plan looks PRs up, then that process is not held up and the landed slice stays recorded", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  const child = syncDuringLookup(forge);
  const planned = await run(["stack", "plan", "--name", "feature/a", "--json"], forge.cwd);
  expect(planned.code, planned.stderr + planned.stdout).toBe(0);
  // The plan asks the forge without the lock, so the sync is never busy.
  expect(child().status, child().stderr + child().stdout).toBe(0);
  expect(entryOf(forge, "feature/a").merged).not.toBeNull();
  const synced = await run(
    ["stack", "sync", "--local", "--name", "feature/a", "--json"],
    forge.cwd,
  );
  expect(synced.code, synced.stderr + synced.stdout).toBe(0);
  expect(entryOf(forge, "feature/a").merged).not.toBeNull();
});

test("stack plan without a name (S5): given another process syncs a landed slice while the plan looks PRs up, then the plan is refused as busy and the landed slice stays recorded", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  const child = syncDuringLookup(forge);
  const planned = await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  expect(planned.code, planned.stdout).toBe(4);
  expect(planned.json()).toMatchObject({ code: "busy" });
  expect(child().status, child().stderr + child().stdout).toBe(0);
  expect(entryOf(forge, "feature/a").merged).not.toBeNull();
});

test("stack plan --name feature/a feature/a feature/b feature/c (S5): given a land records its merge while the plan waits for the stack, then the merge and a restack in progress stay recorded and the plan's new branch is in", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b", "feature/c"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  const pending = {
    from: forge.git("rev-parse", "feature/a"),
    tip: forge.git("rev-parse", "feature/b"),
    onto: forge.git("rev-parse", "main"),
  };
  let planning: ReturnType<typeof run> | null = null;
  const landed = await withStackLock(forge.cwd, "feature/a", async () => {
    planning = run(
      ["stack", "plan", "--name", "feature/a", "feature/a", "feature/b", "feature/c", "--json"],
      forge.cwd,
    );
    // Long enough for the plan to have read the stack and wait for the lock.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const mergeSha = forge.mergeExternally(11);
    const read = readStack(forge.cwd, "feature/a");
    if (!read.ok || !read.data) throw new Error("no stack");
    read.data.branches[0].merged = { pr: 11, mergeSha, at: "2026-01-01T00:00:00.000Z" };
    read.data.branches[1].pendingRestack = pending;
    return writeStack(forge.cwd, read.data);
  });
  expect(landed.ok).toBe(true);
  const planned = await (planning as ReturnType<typeof run> | null);
  expect(planned?.code, planned?.stdout).toBe(0);
  expect(entryOf(forge, "feature/a").merged).toMatchObject({ pr: 11 });
  expect(entryOf(forge, "feature/b").pendingRestack).toEqual(pending);
  expect(entryOf(forge, "feature/c")).toMatchObject({ parent: "feature/b", pr: 13 });
});

test("stack plan (S5): given a re-plan moves the stack to another trunk while a plan that inherits the trunk waits, then the waiting one is refused with a retry", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  forge.git("branch", "develop", "main");
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  let planning: ReturnType<typeof run> | null = null;
  await withStackLock(forge.cwd, "feature/a", async () => {
    planning = run(["stack", "plan", "--name", "feature/a", "--json"], forge.cwd);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const read = readStack(forge.cwd, "feature/a");
    if (!read.ok || !read.data) throw new Error("no stack");
    return writeStack(forge.cwd, { ...read.data, trunk: "develop" });
  });
  const planned = await (planning as ReturnType<typeof run> | null);
  expect(planned?.code, planned?.stdout).toBe(4);
  const read = readStack(forge.cwd, "feature/a");
  expect(read.ok && read.data?.trunk).toBe("develop");
});

test("stack plan (S5): given the stack changes during the plan and again during its second try, then it is refused as busy and the last change stays", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  let changes = 0;
  forgeDeps.runner = (bin, args, options) => {
    if (
      args.some((arg) => arg.includes("pullRequests(headRefName")) &&
      args.includes("head=feature/a")
    ) {
      changes += 1;
      const read = readStack(forge.cwd, "feature/a");
      if (!read.ok || !read.data) throw new Error("no stack");
      read.data.branches[1].pr = 100 + changes;
      writeStack(forge.cwd, read.data);
    }
    return forge.runner(bin, args, options);
  };
  const planned = await run(["stack", "plan", "--name", "feature/a", "--json"], forge.cwd);
  expect(planned.code, planned.stdout).toBe(4);
  expect(planned.json()).toMatchObject({ code: "busy" });
  expect(changes).toBe(2);
  expect(entryOf(forge, "feature/b").pr).toBe(102);
});

const LAND_ANYWAY = ["--unverified", "--reason", "fixture", "--interval", "1s", "--json"];
const mergeTrue = { push: true, pr: true, merge: true };

test("stack plan: given a landed branch nobody touched since, then a re-plan with --name keeps its merge record", async () => {
  const forge = setup("github", mergeTrue, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  await run(["stack", "land", "--max", "1", ...LAND_ANYWAY], forge.cwd);
  const record = entryOf(forge, "feature/a").merged;
  expect(record).toMatchObject({ pr: 11 });
  const again = await run(["stack", "plan", "--name", "feature/a", "--json"], forge.cwd);
  expect(again.code, again.stdout).toBe(0);
  expect(entryOf(forge, "feature/a").merged).toEqual(record);
});

test("recordStack (S5): given a refused sibling, when the printed command runs, then its stack is recorded and fanout status shows it", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b", "feature/c"]);
  const slice = (id: string, dependsOn: string[] = []) => ({
    id,
    branch: `feature/${id}`,
    tier: "standard",
    reason: "parallel",
    scope: [`${id}.txt`],
    dependsOn,
    goal: `ship ${id}`,
    acceptance: [`Given the app, When ${id} runs, Then it works`],
    verify: ["workit check test"],
    forbidden: ["no edits outside SCOPE"],
  });
  const file = path.join(forge.root, "wave.json");
  writeFileSync(
    file,
    JSON.stringify({
      name: "wave",
      trunk: "main",
      slices: [slice("a"), slice("b", ["a"]), slice("c", ["a"])],
    }),
  );
  expect((await run(["fanout", "plan", file, "--json"], forge.cwd)).code).toBe(0);
  const record = (branches: string[]) =>
    recordStack(forge.cwd, { name: "wave/a", trunk: "main", branches });
  expect(record(["feature/a", "feature/b"]).ok).toBe(true);
  const refused = record(["feature/a", "feature/c"]);
  if (refused.ok || !refused.unblock) throw new Error("not refused");
  const [bin, ...argv] = refused.unblock.split(" ");
  expect(bin).toBe("workit");
  const planned = await run(argv, forge.cwd);
  expect(planned.code, planned.stderr).toBe(0);
  const status = await run(
    ["fanout", "status", "--name", "wave", "--offline", "--json"],
    forge.cwd,
  );
  expect(
    status
      .json()
      .data.stacks.map((row: { name: string; slices: string[] }) => [
        row.name !== null,
        row.slices,
      ]),
  ).toEqual([
    [true, ["a", "b"]],
    [true, ["a", "c"]],
  ]);
});

test("recordStack (S5): given a sibling slice recorded the same stack first, then the second is refused and the first one's branch stays", () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b", "feature/c"]);
  const record = (branches: string[]) =>
    recordStack(forge.cwd, { name: "wave/a", trunk: "main", branches });
  expect(record(["feature/a", "feature/b"]).ok).toBe(true);
  // Both `fanout worktree create` calls had read "no stack yet" and chose the bottom's name.
  expect(record(["feature/a", "feature/c"])).toMatchObject({ ok: false, code: "busy" });
  const read = readStack(forge.cwd, "wave/a");
  expect(read.ok && read.data?.branches.map((entry) => entry.branch)).toEqual([
    "feature/a",
    "feature/b",
  ]);
  expect(record(["feature/a", "feature/b", "feature/c"]).ok).toBe(true);
});

for (const verb of ["land", "sync"] as const)
  test(`stack ${verb} (S5): given a land killed after the forge merged and before it recorded that, then the slice counts as merged and nothing is merged twice`, async () => {
    const forge = setup("github", undefined, ["feature/a", "feature/b"]);
    await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
    await verdict(forge, "feature/a");
    await verdict(forge, "feature/b");
    forge.mergeExternally(11);
    // The land's process: it holds the stack and dies there.
    const lib = path.resolve(import.meta.dir, "../../packages/workit-core/src/stack.ts");
    const killed = spawnSync(
      "bun",
      [
        "-e",
        `const { withStackLockSync } = await import(${JSON.stringify(lib)});
         withStackLockSync(process.argv[1], "feature/a", () => process.kill(process.pid, "SIGKILL"));`,
        forge.cwd,
      ],
      { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(killed.status).not.toBe(0);
    expect(existsSync(lockOf(forge))).toBe(true);
    expect(entryOf(forge, "feature/a").merged).toBeNull();

    const next = await run(["stack", verb, "--name", "feature/a", "--json"], forge.cwd);
    expect(next.code, next.stderr + next.stdout).toBe(0);
    expect(entryOf(forge, "feature/a").merged).toMatchObject({ pr: 11 });
    expect(forge.writes.filter((write) => write.startsWith("merge"))).toEqual(
      verb === "land" ? ["merge 11 (external)", "merge 12"] : ["merge 11 (external)"],
    );
    expect(forge.prs.get(12)?.base).toBe("main");
  });

// ---------------------------------------------------------------------------
// #1294: a merge record belongs to a PR and a head commit, not to a branch name

/** As a real forge: a merged PR keeps the head it merged at, whatever its branch does later. */
const freezeMerged = (forge: StackForge) => {
  const heads = new Map<number, string>();
  const inner = forge.runner;
  const freeze = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(freeze);
    if (typeof value !== "object" || value === null) return value;
    const out = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, freeze(item)]),
    ) as Record<string, unknown>;
    const head = heads.get(Number(out.number ?? out.iid));
    if (head && "headRefOid" in out) out.headRefOid = head;
    if (head && "source_branch" in out) out.sha = head;
    return out;
  };
  forgeDeps.runner = (bin, args, options) => {
    for (const pr of forge.prs.values())
      if (pr.state === "open") heads.set(pr.number, forge.tip(pr.branch) as string);
    const result = inner(bin, args, options);
    const open = [...forge.prs.values()].filter((pr) => pr.state !== "merged");
    for (const pr of open) heads.delete(pr.number);
    // Heads are read before the call, so a merge in it is kept as merged.
    try {
      return { ...result, stdout: JSON.stringify(freeze(JSON.parse(result.stdout))) };
    } catch {
      return result;
    } finally {
      for (const pr of open) heads.set(pr.number, forge.tip(pr.branch) as string);
    }
  };
  return heads;
};

const commitFile = (forge: StackForge, file: string, subject: string) => {
  writeFileSync(path.join(forge.cwd, file), `${file}\n`);
  forge.git("add", "-A");
  forge.git("commit", "-q", "-m", subject);
};

const openPr = (forge: StackForge, number: number, branch: string, base: string) => {
  forge.git("push", "-q", "-f", forge.bare, `${branch}:refs/heads/${branch}`);
  forge.prs.set(number, { number, branch, base, state: "open" });
};

/** feature/a landed as PR 11, then made again from the new main with one new commit. */
const reuse = async (kind: "github" | "gitlab" = "github") => {
  const forge = setup(kind, mergeTrue, ["feature/a"]);
  freezeMerged(forge);
  await run(["stack", "plan", "feature/a", "--json"], forge.cwd);
  const first = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
  expect(first.json().data.complete, first.stdout).toBe(true);
  forge.git("switch", "-q", "--detach", "origin/main");
  forge.git("branch", "-D", "feature/a");
  forge.git("switch", "-q", "-c", "feature/a");
  commitFile(forge, "again.txt", "feat: again");
  return forge;
};

const mergesOf = (forge: StackForge) => forge.writes.filter((write) => write.startsWith("merge"));
const landedOf = (out: Awaited<ReturnType<typeof run>>) =>
  (out.json().data.landed ?? []).map((item: { pr: number }) => item.pr);

for (const kind of ["github", "gitlab"] as const)
  test(`stack plan --name (#1294, ${kind}): given a landed branch made again with a new PR and a branch on top, then both new PRs land, bottom first`, async () => {
    const forge = await reuse(kind);
    openPr(forge, 21, "feature/a", "main");
    forge.git("switch", "-q", "-c", "feature/n");
    commitFile(forge, "n.txt", "feat: n");
    openPr(forge, 22, "feature/n", "feature/a");
    const planned = await run(
      ["stack", "plan", "--name", "feature/a", "feature/a", "feature/n", "--json"],
      forge.cwd,
    );
    expect(planned.code, planned.stdout).toBe(0);
    expect(entryOf(forge, "feature/a")).toMatchObject({ merged: null, pr: 21 });
    const landed = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
    expect(landedOf(landed), landed.stdout).toEqual([21, 22]);
    expect(mergesOf(forge)).toEqual(["merge 11", "merge 21", "merge 22"]);
  });

test("stack land (#1294): given a landed branch made again and no new plan, then it names the open PR and is not complete", async () => {
  const forge = await reuse();
  openPr(forge, 21, "feature/a", "main");
  const landed = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
  expect(landed.json().data, landed.stdout).toMatchObject({ landed: [], complete: false });
  expect(landed.json().data.notes.join("\n")).toContain("PR #21");
  const status = await run(["stack", "status"], forge.cwd);
  expect(status.stdout).toContain("PR #21");
  expect(status.stdout).toContain("workit stack plan --name feature/a");
});

test("stack plan without a name (#1294): given a landed branch made again without a PR yet, then sync and status read it as open and its PR lands once opened", async () => {
  const forge = await reuse();
  // The forge deleted the merged branch.
  forge.git("push", "-q", forge.bare, ":refs/heads/feature/a");
  await run(["stack", "plan", "feature/a", "--json"], forge.cwd);
  const status = await run(["stack", "status", "--json"], forge.cwd);
  expect(status.json().data.branches[0], status.stdout).toMatchObject({ merged: false, pr: null });
  const synced = await run(["stack", "sync", "--json"], forge.cwd);
  expect(synced.json().data.merged, synced.stdout).toEqual([]);
  openPr(forge, 21, "feature/a", "main");
  const landed = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
  expect(landedOf(landed), landed.stdout).toEqual([21]);
});

test("stack plan --name (#1294): given the PR lookups fail, then the merge record stays, the output says so, and land is not complete", async () => {
  const forge = await reuse();
  openPr(forge, 21, "feature/a", "main");
  const record = entryOf(forge, "feature/a").merged;
  const working = forgeDeps.runner as ForgeRunner;
  forgeDeps.runner = (bin, args, options) =>
    args.includes("graphql")
      ? {
          status: 1,
          stdout: "",
          stderr: "gh: HTTP 403: Forbidden",
          timedOut: false,
          missing: false,
        }
      : working(bin, args, options);
  const planned = await run(["stack", "plan", "--name", "feature/a"], forge.cwd);
  expect(planned.code, planned.stderr + planned.stdout).toBe(0);
  expect(planned.stdout).toContain("the merge record stays");
  expect(entryOf(forge, "feature/a").merged).toEqual(record);
  forgeDeps.runner = working;
  const landed = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
  expect(landed.json().data.complete).toBe(false);
});

test("stack plan --name (#1294): given the lookups fail and another branch is built on the new work, then the plan is refused and the record stays", async () => {
  const forge = await reuse();
  forge.git("switch", "-q", "-c", "feature/n");
  commitFile(forge, "n.txt", "feat: n");
  const working = forgeDeps.runner as ForgeRunner;
  forgeDeps.runner = (bin, args, options) =>
    args.includes("graphql")
      ? {
          status: 1,
          stdout: "",
          stderr: "gh: HTTP 403: Forbidden",
          timedOut: false,
          missing: false,
        }
      : working(bin, args, options);
  const planned = await run(
    ["stack", "plan", "--name", "feature/a", "feature/a", "feature/n", "--json"],
    forge.cwd,
  );
  expect(planned.code).not.toBe(0);
  expect(planned.json().error).toContain("feature/n is built on");
  expect(entryOf(forge, "feature/a").merged).toMatchObject({ pr: 11 });
});

for (const how of ["amended", "rebased"] as const)
  test(`stack plan --name (#1294): given the forge merged a head ${how} elsewhere and the local branch is untouched, then its record stays and the next PR lands`, async () => {
    const forge = setup("github", mergeTrue, ["feature/a", "feature/b"]);
    freezeMerged(forge);
    await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
    if (how === "rebased") forge.commitElsewhere("main", "other.txt", "x\n");
    const other = path.join(forge.root, "elsewhere");
    const at = (...args: string[]) => {
      const out = spawnSync("git", ["-c", "user.name=u", "-c", "user.email=u@u", ...args], {
        cwd: existsSync(other) ? other : forge.root,
        encoding: "utf8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (out.status !== 0) throw new Error(out.stderr);
    };
    at("clone", "-q", "-b", "feature/a", forge.bare, other);
    if (how === "amended")
      at("commit", "-q", "--amend", "--allow-empty", "-m", "feat: a, reworded");
    else at("rebase", "-q", "origin/main");
    at("push", "-q", "-f", "origin", "HEAD:refs/heads/feature/a");
    (forgeDeps.runner as ForgeRunner)("gh", ["api", "user"], { timeoutMs: 1000 });
    forge.mergeExternally(11);
    const synced = await run(["stack", "sync", "--json"], forge.cwd);
    expect(synced.code, synced.stdout).toBe(0);
    const record = entryOf(forge, "feature/a").merged;
    expect(record).toMatchObject({ pr: 11 });
    const planned = await run(["stack", "plan", "--name", "feature/a", "--json"], forge.cwd);
    expect(planned.code, planned.stdout).toBe(0);
    expect(entryOf(forge, "feature/a").merged).toEqual(record);
    const landed = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
    expect(landedOf(landed), landed.stdout).toEqual([12]);
    expect(landed.json().data.complete).toBe(true);
  });

test("stack plan --name (#1294): given a forgotten local commit on a landed branch, then the rest of the stack still lands and the output names the plan without it", async () => {
  const forge = setup("github", mergeTrue, ["feature/a", "feature/b"]);
  freezeMerged(forge);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  await run(["stack", "land", "--max", "1", ...LAND_ANYWAY], forge.cwd);
  onBranch(forge, "feature/a", () => commitFile(forge, "late.txt", "chore: late"));
  const planned = await run(["stack", "plan", "--name", "feature/a"], forge.cwd);
  expect(planned.code, planned.stdout).toBe(0);
  expect(planned.stdout).toContain("workit stack plan --name feature/a feature/b");
  expect(entryOf(forge, "feature/a").merged).toMatchObject({ pr: 11 });
  const landed = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
  expect(landedOf(landed), landed.stdout).toEqual([12]);
  expect(landed.json().data.complete).toBe(false);
});

test("stack plan without a name (#1294): given a restack in progress, then it stays recorded", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  forge.commitElsewhere("main", "b.txt", "conflicting\n");
  const synced = await run(["stack", "sync", "--json"], forge.cwd);
  expect(synced.json().data.conflict, synced.stdout).toBe("feature/b");
  const pending = entryOf(forge, "feature/b").pendingRestack;
  expect(pending).toBeTruthy();
  const planned = await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  expect(planned.code, planned.stdout).toBe(0);
  expect(entryOf(forge, "feature/b").pendingRestack).toEqual(pending);
});

// ---------------------------------------------------------------------------
// sync says what is true of the change it moved

test("stack sync: given the trunk changed other lines of a file the branch edits, then the same patch keeps its verdict and the output says so", async () => {
  const forge = setup("github", undefined, ["feature/a"], "ts");
  const lines = Array.from({ length: 40 }, (_, index) => `export const v${index} = ${index};`);
  const text = (edit: Record<number, string>) =>
    `${lines.map((line, index) => edit[index] ?? line).join("\n")}\n`;
  forge.commitElsewhere("main", "shared.ts", text({}));
  forge.git("fetch", "-q", "origin");
  forge.git("rebase", "-q", "origin/main");
  writeFileSync(path.join(forge.cwd, "shared.ts"), text({ 35: "export const v35 = 0;" }));
  forge.git("commit", "-qam", "feat: v35");
  forge.git("push", "-q", "-f", forge.bare, "feature/a");
  await run(["stack", "plan", "feature/a", "--json"], forge.cwd);
  await verdict(forge, "feature/a");
  forge.commitElsewhere("main", "shared.ts", text({ 2: "export const v2 = 0;" }));
  const synced = await run(["stack", "sync"], forge.cwd);
  expect(synced.code, synced.stderr + synced.stdout).toBe(0);
  expect(synced.stdout).toContain("same change; verdict carries");
  const check = await run(["ledger", "check", "--branch", "feature/a", "--json"], forge.cwd);
  expect(check.json().data).toMatchObject({ accepted: { accepted: true } });
});

for (const landing of ["merge commit", "rebase"] as const)
  test(`stack sync: given the child holds a parent commit made after the plan and the parent landed by ${landing}, then sync stops naming it, --force leaves only the child's commits, and the gate decides on the old verdict`, async () => {
    // Code files: a docs-only change would carry a verdict by its lane.
    const forge = setup("github", undefined, ["feature/a", "feature/b"], "ts");
    await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
    onBranch(forge, "feature/a", () => commitFile(forge, "a2.ts", "feat: a2"));
    forge.git("rebase", "-q", "feature/a", "feature/b");
    await verdict(forge, "feature/b");
    forge.git("push", "-q", forge.bare, "feature/a");
    forge.commitElsewhere("main", "other.txt", "x\n");
    forge.git("fetch", "-q", "origin");
    forge.git("switch", "-q", "--detach", landing === "rebase" ? "feature/a" : "origin/main");
    if (landing === "rebase") forge.git("rebase", "-q", "origin/main");
    else forge.git("merge", "-q", "--no-ff", "-m", "merge a", "feature/a");
    forge.git("push", "-q", forge.bare, "HEAD:refs/heads/main");
    forge.git("switch", "-q", "feature/b");
    const pr = forge.prs.get(11);
    if (pr) pr.state = "merged";
    const synced = await run(["stack", "sync", "--json"], forge.cwd);
    expect(synced.code, synced.stdout).toBe(3);
    expect(synced.json().data).toMatchObject({
      reason: "content_changed",
      parentCommits: [forge.git("rev-parse", "feature/a")],
    });
    expect(synced.json().error).toContain("(feat: a2) is also on a branch below it");
    const { unblock } = synced.json();
    expect(unblock).toContain("judge it again");
    expect(unblock).toContain("workit stack sync --force feature/b is enough");
    expect(unblock).not.toMatch(/git (?:switch|reset|rebase|checkout)/u);
    const forced = await run(["stack", "sync", "--force", "feature/b", "--json"], forge.cwd);
    expect(forced.code, forced.stdout).toBe(0);
    expect(forge.git("log", "--format=%s", "origin/main..feature/b").split("\n")).toEqual([
      "feat: b",
      "feat: b draft",
    ]);
    const check = await run(["ledger", "check", "--branch", "feature/b", "--json"], forge.cwd);
    // The trunk holds the parent's commit, so the judged head replayed on it is this very tree.
    expect(check.json().data).toMatchObject({ accepted: { accepted: true } });
  });

const fileOn = (forge: StackForge, ref: string, file: string) =>
  forge.git("ls-tree", "--name-only", ref, file) === file;

for (const moved of [false, true])
  test(`stack sync --force: given a commit made on the child after sync stopped${moved ? " and a trunk that moved again" : ""}, then the commit is pushed with the child and the old verdict does not cover it`, async () => {
    const forge = setup("github", undefined, ["feature/a", "feature/b"], "ts");
    await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
    onBranch(forge, "feature/a", () => commitFile(forge, "a2.ts", "feat: a2"));
    forge.git("rebase", "-q", "feature/a", "feature/b");
    await verdict(forge, "feature/b");
    forge.git("push", "-q", forge.bare, "feature/a", "feature/a:refs/heads/main");
    // The trunk must not be the parent's own tip, or there is nothing to restack.
    forge.commitElsewhere("main", "other.txt", "x\n");
    const pr = forge.prs.get(11);
    if (pr) pr.state = "merged";
    const sync = (...more: string[]) => run(["stack", "sync", ...more, "--json"], forge.cwd);
    expect((await sync()).json().data.reason).toBe("content_changed");
    commitFile(forge, "w.ts", "feat: w");
    expect((await sync()).json().data.reason).toBe("content_changed");
    if (moved) forge.commitElsewhere("main", "later.txt", "x\n");
    const forced = await sync("--force", "feature/b");
    expect(forced.code, forced.stdout).toBe(0);
    expect(forge.git("log", "--format=%s", "origin/main..feature/b").split("\n")).toEqual([
      "feat: w",
      "feat: b",
      "feat: b draft",
    ]);
    expect(forge.tip("feature/b")).toBe(forge.git("rev-parse", "feature/b"));
    const check = await run(["ledger", "check", "--branch", "feature/b", "--json"], forge.cwd);
    expect(check.json().data).toMatchObject({ accepted: { accepted: false } });
  });

test("stack land: given the parent cherry-picked the child's first commit, reverted it and landed by squash, then sync drops nothing and the child lands with the file", async () => {
  const forge = setup("github", undefined, ["feature/a", "feature/b"]);
  freezeMerged(forge);
  forge.git("reset", "-q", "--hard", "feature/a");
  commitFile(forge, "y.txt", "feat: y");
  const y = forge.git("rev-parse", "HEAD");
  commitFile(forge, "b.txt", "feat: b");
  forge.git("push", "-q", "-f", forge.bare, "feature/b");
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  await verdict(forge, "feature/b");
  onBranch(forge, "feature/a", () => {
    forge.git("cherry-pick", "-x", y);
    forge.git("revert", "--no-edit", "HEAD");
  });
  forge.git("push", "-q", forge.bare, "feature/a");
  (forgeDeps.runner as ForgeRunner)("gh", ["api", "user"], { timeoutMs: 1000 });
  forge.mergeExternally(11);
  const synced = await run(["stack", "sync", "--json"], forge.cwd);
  expect(synced.code, synced.stdout).toBe(0);
  expect(fileOn(forge, "feature/b", "y.txt")).toBe(true);
  const landed = await run(["stack", "land", "--interval", "1s", "--json"], forge.cwd);
  expect(landedOf(landed), landed.stdout).toEqual([12]);
  forge.git("fetch", "-q", "origin");
  expect(fileOn(forge, "origin/main", "y.txt")).toBe(true);
});

test("stack land: given the child holds a parent commit nobody pushed and the parent landed without it, then the child keeps it and lands it", async () => {
  const forge = setup("github", mergeTrue, ["feature/a", "feature/b"]);
  freezeMerged(forge);
  await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
  onBranch(forge, "feature/a", () => commitFile(forge, "x.txt", "feat: x"));
  forge.git("rebase", "-q", "feature/a", "feature/b");
  (forgeDeps.runner as ForgeRunner)("gh", ["api", "user"], { timeoutMs: 1000 });
  forge.mergeExternally(11);
  const landed = await run(["stack", "land", ...LAND_ANYWAY], forge.cwd);
  expect(landedOf(landed), landed.stdout).toEqual([12]);
  forge.git("fetch", "-q", "origin");
  expect(fileOn(forge, "origin/main", "x.txt")).toBe(true);
});

test("stack restack: given the merged parent goes, then its branch comes back with workit gc --restore", async () => {
  const forge = setup("github");
  await plan(forge);
  const oldA = localBranch(forge, "feature/a") as string;
  forge.mergeExternally(11);
  await run(["stack", "restack", "--json"], forge.cwd);
  expect(localBranch(forge, "feature/a")).toBeNull();
  const restored = await run(["gc", "--restore", "feature/a"], forge.cwd);
  expect(restored.code, restored.stderr + restored.stdout).toBe(0);
  expect(localBranch(forge, "feature/a")).toBe(oldA);
});

test.skipIf(process.platform === "win32")(
  "stack sync: given an uncommitted edit in a file the printed undo changes, then the undo refuses and changes nothing, and pasted again without the edit it works",
  async () => {
    const forge = setup("github", undefined, ["feature/a", "feature/b"]);
    await run(["stack", "plan", "feature/a", "feature/b", "--json"], forge.cwd);
    forge.git("switch", "-q", "feature/b");
    const old = forge.git("rev-parse", "feature/b");
    forge.commitElsewhere("main", "extra.txt", "extra\n");
    forge.commitElsewhere("main", "b.txt", "b draft\n");
    const refused = await run(["stack", "sync", "--json"], forge.cwd);
    expect(refused.json().data).toMatchObject({ reason: "content_changed" });
    const undo = /^to undo: (.+)$/mu.exec(refused.json().unblock)?.[1] ?? "";
    const paste = () =>
      spawnSync("sh", ["-c", undo], { cwd: "/", encoding: "utf8", timeout: 30_000 });
    const moved = forge.git("rev-parse", "feature/b");
    const extra = path.join(forge.cwd, "extra.txt");
    writeFileSync(extra, "my edit\n");
    expect(paste().status).not.toBe(0);
    expect(forge.git("rev-parse", "feature/b")).toBe(moved);
    expect(forge.git("diff", "--name-only", "HEAD")).toBe("extra.txt");
    expect(readFileSync(extra, "utf8")).toBe("my edit\n");
    forge.git("checkout", "-q", "--", "extra.txt");
    const undone = paste();
    expect(undone.status, undone.stderr).toBe(0);
    expect(forge.git("rev-parse", "feature/b")).toBe(old);
    expect(forge.git("status", "--porcelain")).toBe("");
  },
);

// #1398: git merges these two without a conflict, the new entry under the release.
const unsureStack = async () => {
  const forge = setup("github");
  await plan(forge);
  const log = (release: string, ...entries: string[]) =>
    `# Changelog\n\n## [Unreleased]\n\n${release}### Fixed\n\n${entries.map((one) => `- ${one}\n`).join("")}`;
  const commitLog = (branch: string, text: string) =>
    onBranch(forge, branch, () => {
      writeFileSync(path.join(forge.cwd, "CHANGELOG.md"), text);
      forge.git("add", "CHANGELOG.md");
      forge.git("commit", "-qm", "docs: changelog");
    });
  const sync = (...more: string[]) =>
    run(["stack", "sync", "--local", "--json", ...more], forge.cwd);
  commitLog("feature/a", log("", "alpha", "beta", "gamma", "delta"));
  expect((await sync()).code).toBe(0);
  commitLog("feature/b", log("", "alpha", "beta, better", "gamma", "delta", "brand new"));
  expect((await sync()).code).toBe(0);
  commitLog("feature/a", log("## [1.0.0] - 2026-01-01\n\n", "alpha", "beta", "gamma", "delta"));
  const stopped = await sync();
  expect(stopped.code, stopped.stdout).toBe(3);
  return { forge, sync, stopped: stopped.json() };
};
const STACK_RIGHT =
  "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- beta, better\n- brand new\n\n## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- alpha\n- beta\n- gamma\n- delta\n";

test("stack sync: a changelog its merge is not sure of stops naming the line and the entry, sync refuses while it is wrong, and what is printed ends with a right changelog", async () => {
  const { forge, sync, stopped } = await unsureStack();
  const { worktree } = stopped.data;
  expect(stopped.data.conflict).toBe("feature/b");
  expect(stopped.error).toContain("Workit's merge would lose or repeat the line");
  expect(stopped.error).toContain('"brand new"');
  const mend = `workit changelog check --fix --cwd ${worktree}`;
  expect(stopped.unblock).toStartWith(`${mend}  # then: workit stack sync --local; or `);

  // Added without a look: sync does not go on.
  spawnSync("git", ["add", "CHANGELOG.md"], { cwd: worktree, timeout: 30_000 });
  const refused = await sync();
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain('"brand new" is under [1.0.0], Fixed');
  expect(refused.json().unblock).toStartWith(mend);

  const mended = await run(mend.split(" ").slice(1), forge.cwd);
  expect(mended.stdout, mended.stderr).toContain("next: workit stack sync");
  // The rebase goes on without an editor; the change is another one, as after any resolved stop.
  const changed = await sync();
  expect(changed.json().data, changed.stdout).toMatchObject({ reason: "content_changed" });
  const forced = await sync("--force", "feature/b");
  expect(forced.code, forced.stdout).toBe(0);
  expect(forge.git("show", "feature/b:CHANGELOG.md")).toBe(STACK_RIGHT.trim());
});

test("stack sync: given a restack finished by plain git with the entry still in the release, Then sync refuses also with --force and its undo leads back to the stop", async () => {
  const { forge, sync, stopped } = await unsureStack();
  const old = forge.git("rev-parse", "feature/b");
  const inside = (...args: string[]) =>
    spawnSync("git", args, { cwd: stopped.data.worktree, encoding: "utf8", timeout: 30_000 });
  inside("add", "CHANGELOG.md");
  inside("-c", "core.editor=true", "rebase", "--continue");
  expect(forge.git("rev-parse", "feature/b")).not.toBe(old);
  const refused = await sync("--force", "feature/b");
  expect(refused.code).toBe(3);
  expect(refused.json().data.reason).toBe("changelog_misplaced");
  expect(refused.json().error).toContain('"brand new" is under [1.0.0], Fixed');
  expect(refused.json().unblock).toContain(old);
});
