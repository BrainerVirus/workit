// Regression tests for pr-ops.ts verdict TOCTOU race: a failed verdict or a
// void recorded during network fetches (baseCiState) or consent wait must block
// pr.merge.intent and prevent the forge merge call.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { actorFromEnv, appendObserved, readLedger } from "@/packages/workit-core/src/ledger";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-merge-verdict-race-");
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

const run = async (argv: string[], cwd: string, env: NodeJS.ProcessEnv) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};
const as = (session: string) => ({ ...process.env, WORKIT_SESSION_ID: session });

const GH_STATUS = 'graphql status {"owner":"o","name":"r","number":"12"}';

const makeSetup = (onBaseChecks: (repo: ForgeRepo) => void) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
  let mergeCalled = false;
  let injected = false;
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    "graphql branch-checks": () => {
      if (!injected) {
        injected = true;
        onBaseChecks(repo);
      }
      return JSON.stringify({
        data: {
          repository: {
            object: {
              oid: "{{BASE}}",
              statusCheckRollup: {
                contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        },
      });
    },
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
    "graphql find": fixture("github/find-pr.json"),
    [GH_STATUS]: () => fixture(mergeCalled ? "github/pr-merged.json" : "github/pr-passing.json"),
    "PUT repos/o/r/pulls/12/merge": () => {
      mergeCalled = true;
      return JSON.stringify({ sha: "{{BASE}}", merged: true, message: "merged" });
    },
  };
  Object.assign(forgeDeps, {
    runner: replayRunner(routes, repo.subs),
    sleep: async () => {},
    now: () => 0,
  });
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          verification: "independent",
          deleteBranch: false,
          vcs: { provider: "github", account: "octo" },
          autonomy: { merge: true },
        },
      ],
    }),
  );
  return { repo, wasMerged: () => mergeCalled, wasInjected: () => injected };
};

test("Given an accepted verdict, When a failed verdict is recorded during baseCiState network fetches before pr.merge.intent, Then merge is blocked with failed_verdict and forge merge never runs", async () => {
  const { repo, wasMerged, wasInjected } = makeSetup((target) => {
    const reviewer = actorFromEnv({ WORKIT_SESSION_ID: "reviewer-late" });
    appendObserved(target.cwd, {
      type: "verdict",
      actor: reviewer,
      branch: "feature/x",
      head: target.head,
      result: "failed",
      how: "late race check failed",
    });
  });

  const okVerdict = await run(
    [
      "ledger",
      "verdict",
      "verified",
      "--head",
      repo.head,
      "--how",
      "initial review passed",
      "--json",
    ],
    repo.cwd,
    as("reviewer-1"),
  );
  expect(okVerdict.code, okVerdict.stdout).toBe(0);

  const merged = await run(["pr", "merge", "--json"], repo.cwd, as("author-1"));
  expect(wasInjected()).toBe(true);
  expect(merged.code, merged.stdout).toBe(3);
  expect(merged.json()).toMatchObject({ ok: false, data: { reason: "failed_verdict" } });
  expect(wasMerged()).toBe(false);
});

test("Given an accepted verdict, When that verdict is voided during network fetches before pr.merge.intent, Then merge is blocked with needs_verdict and forge merge never runs", async () => {
  let verdictId = "";
  const { repo, wasMerged, wasInjected } = makeSetup((target) => {
    const user = actorFromEnv({ WORKIT_SESSION_ID: "user-terminal" });
    appendObserved(target.cwd, {
      type: "verdict.voided",
      actor: user,
      target: verdictId,
      targetResult: "verified",
      targetKind: "review",
      reason: "voided while merge waited on network",
    });
  });

  const okVerdict = await run(
    [
      "ledger",
      "verdict",
      "verified",
      "--head",
      repo.head,
      "--how",
      "initial review passed",
      "--json",
    ],
    repo.cwd,
    as("reviewer-1"),
  );
  expect(okVerdict.code, okVerdict.stdout).toBe(0);
  verdictId = okVerdict.json().data.id as string;

  const merged = await run(["pr", "merge", "--json"], repo.cwd, as("author-1"));
  expect(wasInjected()).toBe(true);
  expect(merged.code, merged.stdout).toBe(3);
  expect(merged.json()).toMatchObject({ ok: false, data: { reason: "needs_verdict" } });
  expect(wasMerged()).toBe(false);
});

test("Given an accepted verdict and --unverified, When that verdict is voided during network fetches before pr.merge.intent, Then merge.unverified is recorded and pr.merge.intent clears the voided verdictId", async () => {
  let verdictId = "";
  const { repo, wasMerged, wasInjected } = makeSetup((target) => {
    const user = actorFromEnv({ WORKIT_SESSION_ID: "user-terminal" });
    appendObserved(target.cwd, {
      type: "verdict.voided",
      actor: user,
      target: verdictId,
      targetResult: "verified",
      targetKind: "review",
      reason: "voided while merge waited on network",
    });
  });

  const okVerdict = await run(
    [
      "ledger",
      "verdict",
      "verified",
      "--head",
      repo.head,
      "--how",
      "initial review passed",
      "--json",
    ],
    repo.cwd,
    as("reviewer-1"),
  );
  expect(okVerdict.code, okVerdict.stdout).toBe(0);
  verdictId = okVerdict.json().data.id as string;

  const merged = await run(
    ["pr", "merge", "--unverified", "--reason", "user approved bypass", "--json"],
    repo.cwd,
    as("author-1"),
  );
  expect(wasInjected()).toBe(true);
  expect(merged.code, merged.stdout).toBe(0);
  expect(wasMerged()).toBe(true);
  expect(merged.json().data.verdict).toMatchObject({
    required: false,
    accepted: false,
    verdictId: null,
    review: "none",
  });
  expect(merged.json().data.unverified).toMatchObject({
    reason: "user approved bypass",
  });

  const ledger = readLedger(repo.cwd);
  expect(ledger.ok).toBe(true);
  const rows = ledger.ok ? ledger.value.rows : [];
  const bypassIdx = rows.findIndex((row) => row.type === "merge.unverified");
  const intentIdx = rows.findIndex((row) => row.type === "pr.merge.intent");
  expect(bypassIdx).toBeGreaterThan(-1);
  expect(intentIdx).toBeGreaterThan(bypassIdx);
  expect(rows[intentIdx]).toMatchObject({
    verdictId: null,
    review: "none",
    unverified: rows[bypassIdx].id,
  });
});
