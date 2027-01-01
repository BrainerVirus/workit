import "@/test/shared/state-isolation";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { timeboxMs } from "@/packages/workit-core/src/fanout-status";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import type { ForgeRunner } from "@/packages/workit-core/src/forge/exec";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { worktreeDeps } from "@/packages/workit-core/src/fanout-worktree";
import { makeStackForge, type StackForge } from "@/test/shared/helpers/stack-forge";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

// G3 + G4: `workit fanout status` (liveness, PR/CI, verdict, landed, landing
// order) and `workit fanout worktree create|release`, on real git
// repositories; the forge is the stateful fake gh over a bare remote, whose
// merges really squash into main.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-fanout-status-config-");
});
afterAll(() => configHome.restore());

const cleanups: Array<() => void> = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const run = async (cwd: string, argv: string[], session = "lead-1") => {
  let stdout = "";
  let stderr = "";
  const code = await main(judgingTip(cwd, argv), {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: session },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const rowsOf = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

/** A slice with a complete brief. */
const slice = (id: string, scope: string[], extra: Record<string, unknown> = {}) => ({
  id,
  branch: `feature/${id}`,
  tier: "standard",
  reason: "parallel",
  scope,
  goal: `ship ${id}`,
  acceptance: [`Given the app, When ${id} runs, Then it works`],
  verify: ["workit check test"],
  forbidden: ["no edits outside SCOPE"],
  ...extra,
});

const plan = async (cwd: string, root: string, slices: unknown[]) => {
  const file = path.join(root, `plan-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify({ name: "wave", trunk: "main", slices }));
  const result = await run(cwd, ["fanout", "plan", file, "--json"]);
  expect(result.code, result.stderr + result.stdout).toBe(0);
};

const status = async (cwd: string, ...args: string[]) => {
  const result = await run(cwd, ["fanout", "status", ...args, "--json"]);
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const data = result.json().data;
  const byId = Object.fromEntries(data.slices.map((s: { id: string }) => [s.id, s])) as Record<
    string,
    Record<string, unknown>
  >;
  return { data, byId };
};

const verify = (cwd: string, branch: string) =>
  run(
    cwd,
    ["ledger", "verdict", "verified", "--how", "ran the suite", "--branch", branch, "--json"],
    "reviewer-2",
  );

/**
 * The fake GitHub over a bare remote with a stack a <- b (PR 11, 12), each
 * branch adding `<slug>.txt` in two commits, and a workspace that routes this
 * checkout to it (account octo).
 */
const forgeSetup = (kind: "github" | "gitlab" = "github"): StackForge => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const forge = makeStackForge(kind, ["feature/a", "feature/b"]);
  cleanups.push(forge.cleanup);
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${forge.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: kind, account: "octo" },
        },
      ],
    }),
  );
  Object.assign(forgeDeps, {
    runner: forge.runner,
    sleep: async () => {},
    now: () => 0,
  });
  forge.git("switch", "-q", "main");
  return forge;
};

const stackPlan = (forge: StackForge) =>
  plan(forge.cwd, forge.root, [slice("a", ["a.txt"]), slice("b", ["b.txt"], { dependsOn: ["a"] })]);

/** gh is not installed: every forge call reports a missing binary. */
const noGh: ForgeRunner = () => ({
  status: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  missing: true,
});

// ---------------------------------------------------------------------------
// status with the forge

// Each test plans into a state dir of its own, so the managed worktree root
// (<state>/worktrees/app) holds only that test's worktrees.
let testState = "";
const previousState = process.env.WORKIT_STATE_DIR;
beforeEach(() => {
  testState = mkdtempSync(path.join(os.tmpdir(), "wk-fanout-state-"));
  process.env.WORKIT_STATE_DIR = testState;
});
afterEach(() => {
  process.env.WORKIT_STATE_DIR = previousState;
  rmSync(testState, { recursive: true, force: true });
});
/** Where `fanout plan` puts slice `id` of the repo `app` by default. */
const managedWt = (id: string) => path.join(testState, "worktrees", "app", id);

test("fanout status: given slice a verified with PR #11 open and passing and slice b unverified, when shown, then a is ready with PR and CI, b is active, and the landing order is a", async () => {
  const forge = forgeSetup();
  await stackPlan(forge);
  await verify(forge.cwd, "feature/a");
  const { data, byId } = await status(forge.cwd);
  expect(data.forge).toEqual({ available: true, error: null });
  expect(byId.a).toMatchObject({
    state: "ready",
    branchExists: true,
    head: forge.tip("feature/a"),
    pr: { number: 11, url: "https://github.com/o/r/pull/11", state: "open" },
    ci: "passing",
    verdict: { accepted: true, basis: "fresh" },
    landed: null,
    stuck: false,
  });
  expect(byId.b).toMatchObject({
    state: "active",
    pr: { number: 12, state: "open" },
    ci: "passing",
    verdict: { accepted: false, basis: "none" },
    waitsFor: ["a"],
  });
  expect(data.landingOrder).toEqual(["a"]);
  expect(data.next).toBe("land in this order: a (workit fanout check first; workit pr merge each)");
});

for (const kind of ["github", "gitlab"] as const)
  test(`fanout status and check (${kind}): given slice a squash-merged on the forge and its branch deleted locally, when shown and checked, then a is landed through its merged PR and b stops waiting for it`, async () => {
    const forge = forgeSetup(kind);
    await stackPlan(forge);
    // The verdict on a's head links that branch to this slice in the ledger.
    await verify(forge.cwd, "feature/a");
    await verify(forge.cwd, "feature/b");
    forge.mergeExternally(11);
    forge.git("fetch", "-q", "origin");
    forge.git("branch", "-q", "-D", "feature/a");
    forge.git("update-ref", "-d", "refs/remotes/origin/feature/a");

    const { data, byId } = await status(forge.cwd);
    expect(byId.a).toMatchObject({
      state: "landed",
      branchExists: false,
      landed: { how: "pr_merged", pr: 11 },
    });
    expect(byId.b).toMatchObject({ state: "ready", waitsFor: [] });
    expect(data.landingOrder).toEqual(["b"]);

    const check = await run(forge.cwd, ["fanout", "check", "--json"]);
    expect(check.code, check.stdout).toBe(0);
    const slices = check.json().data.slices;
    expect(slices[0]).toMatchObject({
      id: "a",
      status: "landed",
      landed: { how: "pr_merged", pr: 11 },
    });
    // b is diffed against a's merged head, so only b.txt counts as its change.
    expect(slices[1]).toMatchObject({
      id: "b",
      status: "ready",
      waitsFor: [],
      changed: 1,
    });
    expect(check.json().data.next).toBe(
      "land in this order: b (workit pr merge each once verified; stacked slices with workit stack land)",
    );
  });

/** Slice a's PR squash-merged on the forge while this checkout's origin/main is not fetched. */
const staleTrunk = async () => {
  const forge = forgeSetup();
  await stackPlan(forge);
  await verify(forge.cwd, "feature/a");
  const before = forge.git("rev-parse", "refs/remotes/origin/main");
  const merged = forge.mergeExternally(11);
  return { forge, before, merged };
};

test("fanout status: given a PR the forge reports merged and an origin/main that has not been fetched since, when shown online, then it fetches the trunk once and reads landed, not reverted", async () => {
  const { forge, before, merged } = await staleTrunk();
  expect(forge.git("rev-parse", "refs/remotes/origin/main")).toBe(before);
  const { byId } = await status(forge.cwd);
  expect(byId.a).toMatchObject({ state: "landed", landed: { how: "pr_merged", pr: 11 } });
  expect(byId.a.notes).toEqual([]);
  expect(forge.git("rev-parse", "refs/remotes/origin/main")).toBe(merged);
});

test("fanout status: given a stale origin/main and a merged PR that was then really reverted, when shown online, then the fetch happens and the slice still reads reverted", async () => {
  const { forge } = await staleTrunk();
  const other = path.join(forge.root, "reverter");
  git(forge.root, "clone", "-q", forge.bare, other);
  git(other, "rm", "-q", "a.txt");
  git(other, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "revert a");
  git(other, "push", "-q", "origin", "HEAD:refs/heads/main");
  const { byId } = await status(forge.cwd);
  expect(byId.a.landed).toBeNull();
  expect(byId.a.notes).toEqual([
    "landed (pr_merged #11), then reverted on the trunk: its paths read as before it",
  ]);
});

test("fanout status: given a stale origin/main and a fetch that fails, when shown online, then the slice is not called reverted and the note gives the fetch command", async () => {
  const { forge, before } = await staleTrunk();
  const gone = path.join(forge.root, "no-such-remote.git");
  git(forge.cwd, "config", "remote.origin.url", gone);
  const { byId } = await status(forge.cwd);
  expect(byId.a).toMatchObject({ state: "landed", landed: { how: "pr_merged", pr: 11 } });
  expect(byId.a.notes).toEqual([
    "origin/main could not be refreshed, so a revert check may be stale: run git fetch origin main",
  ]);
  expect(forge.git("rev-parse", "refs/remotes/origin/main")).toBe(before);
});

test("fanout check: given the same landed slice a with the forge turned off, when checked, then a reads as not started and b waits for it (the forge is what tells a squash merge after the branch is gone)", async () => {
  const forge = forgeSetup();
  await stackPlan(forge);
  forge.mergeExternally(11);
  forge.git("fetch", "-q", "origin");
  forge.git("branch", "-q", "-D", "feature/a");
  forge.git("update-ref", "-d", "refs/remotes/origin/feature/a");
  const check = await run(forge.cwd, ["fanout", "check", "--offline", "--json"]);
  expect(check.code).toBe(3);
  const [a, b] = check.json().data.slices;
  expect(a).toMatchObject({ id: "a", status: "blocked", landed: null });
  expect(b).toMatchObject({ id: "b", status: "blocked", waitsFor: ["a"] });
});

test("fanout status: given a merged PR for a reused branch name that the ledger never linked to this slice and no branch, when shown, then the slice reads as not started, not landed", async () => {
  const forge = forgeSetup();
  forge.mergeExternally(11);
  forge.git("fetch", "-q", "origin");
  forge.git("branch", "-q", "-D", "feature/a");
  forge.git("update-ref", "-d", "refs/remotes/origin/feature/a");
  await stackPlan(forge);
  const { byId } = await status(forge.cwd);
  expect(byId.a).toMatchObject({ state: "not_started", landed: null, pr: null });
  expect(byId.a.notes).toEqual([
    "feature/a is gone; merged #11 is not linked to this slice in the ledger (an older branch of the same name?)",
  ]);
});

test("fanout status: given a verdict that linked feature/a's merged head before this fanout was planned, when the branch is gone, then that older row does not make the slice landed", async () => {
  const forge = forgeSetup();
  await verify(forge.cwd, "feature/a");
  forge.mergeExternally(11);
  forge.git("fetch", "-q", "origin");
  forge.git("branch", "-q", "-D", "feature/a");
  forge.git("update-ref", "-d", "refs/remotes/origin/feature/a");
  await Bun.sleep(5);
  await stackPlan(forge);
  const { byId } = await status(forge.cwd);
  expect(byId.a).toMatchObject({ state: "not_started", landed: null });
});

test("fanout status: given slice a's worktree made under its current definition and its PR squash-merged with the branch gone, when re-planned with sibling b edited or a's brief-only fields edited it stays landed, and when a's definition is edited it is no longer linked, though its older rows still count as liveness", async () => {
  const forge = forgeSetup();
  await stackPlan(forge);
  const created = await run(forge.cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(created.code, created.stderr + created.stdout).toBe(0);
  expect(rowsOf(forge.cwd, "fanout.worktree.created").at(-1)?.sliceHash).toMatch(/^[0-9a-f]{16}$/);
  expect((await run(forge.cwd, ["fanout", "worktree", "release", "a", "--json"])).code).toBe(0);
  forge.mergeExternally(11);
  forge.git("fetch", "-q", "origin");
  forge.git("branch", "-q", "-D", "feature/a");
  forge.git("update-ref", "-d", "refs/remotes/origin/feature/a");
  // Only the worktree row links feature/a to slice a: no verdict on its head.
  expect((await status(forge.cwd)).byId.a).toMatchObject({
    state: "landed",
    landed: { how: "pr_merged", pr: 11 },
  });

  await Bun.sleep(5);
  await plan(forge.cwd, forge.root, [
    slice("a", ["a.txt"]),
    slice("b", ["b.txt"], { dependsOn: ["a"], goal: "ship b, now with paging" }),
  ]);
  expect((await status(forge.cwd)).byId.a).toMatchObject({
    state: "landed",
    landed: { how: "pr_merged", pr: 11 },
  });

  // A typo fix in a's timebox, tier or context is not a new definition.
  await Bun.sleep(5);
  await plan(forge.cwd, forge.root, [
    slice("a", ["a.txt"], { timebox: "50 minutes", tier: "hard", context: "see the spec" }),
    slice("b", ["b.txt"], { dependsOn: ["a"], goal: "ship b, now with paging" }),
  ]);
  expect((await status(forge.cwd)).byId.a).toMatchObject({ state: "landed" });

  await Bun.sleep(5);
  await plan(forge.cwd, forge.root, [
    slice("a", ["a.txt"], { goal: "ship a again, differently" }),
    slice("b", ["b.txt"], { dependsOn: ["a"], goal: "ship b, now with paging" }),
  ]);
  const { byId, data } = await status(forge.cwd);
  expect(byId.a).toMatchObject({
    state: "not_started",
    landed: null,
    pr: null,
    branchExists: false,
  });
  // Liveness is not reset by a re-plan: the old worktree rows still show when a last moved.
  expect(byId.a.lastActivityAt).not.toBeNull();
  expect(byId.a.notes).toEqual([
    "feature/a is gone; merged #11 is not linked to this slice in the ledger (an older branch of the same name?)",
  ]);
  expect(data.spawnable).toContain("a");
});

test("fanout status: given gh hangs on every PR lookup, when shown, then it asks once, marks the forge down for the rest of the run, and git decides every slice", async () => {
  const forge = forgeSetup();
  await stackPlan(forge);
  let lookups = 0;
  const hanging: ForgeRunner = (bin, args, options) => {
    if (args.includes("graphql")) {
      lookups += 1;
      return { status: null, stdout: "", stderr: "", timedOut: true, missing: false };
    }
    return forge.runner(bin, args, options);
  };
  Object.assign(forgeDeps, { runner: hanging });
  const { data, byId } = await status(forge.cwd);
  expect(lookups).toBe(1);
  expect(data.forge.available).toBe(false);
  expect(data.forge.error).toContain("timed out");
  expect(
    data.notes.some((note: string) => note.startsWith("forge went down during this run")),
  ).toBe(true);
  expect(byId.a).toMatchObject({ pr: null, ci: "unknown", state: "active" });
  expect(byId.b).toMatchObject({ pr: null, ci: "unknown" });
  expect(byId.b.reasons).not.toContain("no PR");
});

// ---------------------------------------------------------------------------
// offline

test("fanout status: given gh is not installed and slice a was squash-merged with its branch kept, when shown, then it still answers (exit 0) without PR or CI, says the forge is off, and git alone detects the squash", async () => {
  const forge = forgeSetup();
  await stackPlan(forge);
  forge.mergeExternally(11);
  forge.git("fetch", "-q", "origin");
  Object.assign(forgeDeps, { runner: noGh });

  const result = await run(forge.cwd, ["fanout", "status"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("forge off");
  expect(result.stdout).toContain("landed (squash_patch)");

  const { data, byId } = await status(forge.cwd);
  expect(data.forge.available).toBe(false);
  expect(data.forge.error).toContain("gh is not installed");
  expect(data.notes[0]).toStartWith("forge unavailable (gh is not installed");
  expect(byId.a).toMatchObject({
    state: "landed",
    pr: null,
    landed: { how: "squash_patch", pr: null },
  });
  expect(byId.b).toMatchObject({ pr: null, ci: "unknown", waitsFor: [] });
});

// ---------------------------------------------------------------------------
// STUCK, on a local repository

const localRepo = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-fanout-status-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "app");
  const hooks = path.join(root, "hooks");
  mkdirSync(cwd);
  mkdirSync(hooks);
  git(cwd, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", hooks],
  ])
    git(cwd, "config", key, value);
  writeFileSync(path.join(cwd, "README.md"), "# app\n");
  mkdirSync(path.join(cwd, "src"));
  writeFileSync(path.join(cwd, "src", "core.ts"), "export const core = 1;\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "chore: base");
  return { root, cwd };
};

/** Commit `file` on a new branch, every git timestamp (commit and reflog) `minutesAgo` ago. */
const branchAt = (cwd: string, branch: string, file: string, minutesAgo: number) => {
  const when = `${Math.floor(Date.now() / 1000) - minutesAgo * 60} +0000`;
  const env = {
    ...process.env,
    GIT_COMMITTER_DATE: when,
    GIT_AUTHOR_DATE: when,
  };
  const at = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  at("switch", "-q", "-c", branch);
  writeFileSync(path.join(cwd, file), `${branch}\n`);
  at("add", "-A");
  at("commit", "-qm", `feat: ${branch}`);
  at("switch", "-q", "main");
};

test("fanout status: given a slice whose last commit and branch update are 2 hours old, when shown, then it is STUCK at the default 30 minutes, not with --stuck-after 3h, and a ledger row on its branch counts as activity", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [
    slice("idle", ["idle.ts"]),
    slice("boxed", ["boxed.ts"], { timebox: "3 hours" }),
    slice("fresh", ["fresh.ts"]),
  ]);
  branchAt(cwd, "feature/idle", "idle.ts", 120);
  branchAt(cwd, "feature/boxed", "boxed.ts", 120);
  branchAt(cwd, "feature/fresh", "fresh.ts", 5);

  const first = await status(cwd);
  expect(first.byId.idle).toMatchObject({
    state: "stuck",
    stuck: true,
    stuckAfterMinutes: 30,
  });
  expect(first.byId.idle.idleMinutes).toBeGreaterThanOrEqual(120);
  // Its TIMEBOX (3 hours) replaces the default.
  expect(first.byId.boxed).toMatchObject({
    state: "active",
    stuck: false,
    stuckAfterMinutes: 180,
  });
  expect(first.byId.fresh).toMatchObject({ state: "active", stuck: false });
  expect(first.data.stuck).toEqual(["idle"]);
  expect(first.data.next).toStartWith(
    "replace idle: stop the worker, then workit fanout worktree release idle",
  );

  const compound = await status(cwd, "--stuck-after", "1h30m");
  expect(compound.byId.idle).toMatchObject({ stuck: true, stuckAfterMinutes: 90 });

  const patient = await status(cwd, "--stuck-after", "3h");
  expect(patient.byId.idle).toMatchObject({ state: "active", stuck: false });
  expect(patient.data.stuck).toEqual([]);

  const human = await run(cwd, ["fanout", "status"]);
  expect(human.stdout).toContain("STUCK       idle (feature/idle)");

  const ruling = await run(cwd, [
    "ledger",
    "ruling",
    "keep the old parser",
    "--why",
    "callers depend on it",
    "--cost-if-wrong",
    "one more refactor",
    "--branch",
    "feature/idle",
  ]);
  expect(ruling.code, ruling.stderr).toBe(0);
  const after = await status(cwd);
  expect(after.byId.idle).toMatchObject({ state: "active", stuck: false });
});

test("fanout status: given --stuck-after with no unit it understands, when shown, then it is a usage error", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  const result = await run(cwd, ["fanout", "status", "--stuck-after", "soon", "--json"]);
  expect(result.code).toBe(2);
  expect(result.json().error).toContain("--stuck-after takes a duration");
});

test("fanout status: given a merge-commit landing and a not-started dependent, when shown offline, then the merged slice is landed on_trunk and the dependent is spawnable", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [
    slice("api", ["api.ts"]),
    slice("docs", ["docs.md"], { dependsOn: ["api"], base: "main" }),
  ]);
  branchAt(cwd, "feature/api", "api.ts", 10);
  git(cwd, "merge", "-q", "--no-ff", "-m", "Merge feature/api", "feature/api");
  const { data, byId } = await status(cwd, "--offline");
  expect(byId.api).toMatchObject({
    state: "landed",
    landed: { how: "on_trunk", pr: null },
  });
  expect(byId.docs).toMatchObject({ state: "not_started", waitsFor: [] });
  expect(data.spawnable).toEqual(["docs"]);
  expect(data.next).toStartWith("spawn docs");
});

test("fanout status: given a slice stacked on a verified, landed parent that also depends on a second, unstarted slice, when shown, then it waits for the second and is not spawnable", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [
    slice("api", ["api.ts"]),
    slice("db", ["db.ts"]),
    slice("docs", ["docs.md"], { dependsOn: ["api", "db"], base: "feature/api" }),
  ]);
  branchAt(cwd, "feature/api", "api.ts", 5);
  await verify(cwd, "feature/api");
  git(cwd, "merge", "-q", "--no-ff", "-m", "Merge feature/api", "feature/api");
  const { data, byId } = await status(cwd, "--offline");
  expect(byId.api.state).toBe("landed");
  expect(byId.docs).toMatchObject({ state: "waiting", waitsFor: ["db"] });
  expect(data.spawnable).toEqual(["db"]);
});

test("fanout status: given a not-started slice stacked on an unverified parent, when shown, then it waits; once the parent has an accepted verdict it is spawnable", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [
    slice("api", ["api.ts"]),
    slice("docs", ["docs.md"], { dependsOn: ["api"] }),
  ]);
  branchAt(cwd, "feature/api", "api.ts", 5);
  const before = await status(cwd, "--offline");
  expect(before.byId.docs).toMatchObject({ state: "waiting", waitsFor: ["api"] });
  expect(before.data.spawnable).toEqual([]);
  await verify(cwd, "feature/api");
  const after = await status(cwd, "--offline");
  expect(after.byId.docs).toMatchObject({ state: "not_started" });
  expect(after.data.spawnable).toEqual(["docs"]);
  expect(after.data.landingOrder).toEqual(["api"]);
  // Offline it cannot see PRs: the next step says to open one, not to merge.
  expect(after.data.next).toStartWith(
    "land in this order: api once each has a PR (offline: PRs unchecked; open a missing one with workit git push && workit pr create --fill",
  );
});

test("fanout status: given a branch created at main and only fast-forwarded after trunk moved, when shown offline, then it is not landed (no commit was made on it)", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  git(cwd, "branch", "feature/a", "main");
  writeFileSync(path.join(cwd, "other.ts"), "export const other = 1;\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "feat: trunk moved");
  git(cwd, "switch", "-q", "feature/a");
  git(cwd, "merge", "-q", "--ff-only", "main");
  git(cwd, "switch", "-q", "main");
  const { byId } = await status(cwd, "--offline");
  expect(byId.a).toMatchObject({ landed: null, state: "active" });
});

test("fanout status: given a slice merged into main and then reverted, when shown offline, then it is not landed and the note says it was reverted", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("api", ["api.ts"])]);
  branchAt(cwd, "feature/api", "api.ts", 10);
  git(cwd, "merge", "-q", "--no-ff", "-m", "Merge feature/api", "feature/api");
  expect((await status(cwd, "--offline")).byId.api.state).toBe("landed");
  git(cwd, "revert", "--no-edit", "-m", "1", "HEAD");
  const { byId } = await status(cwd, "--offline");
  expect(byId.api).toMatchObject({ landed: null, state: "active" });
  expect(byId.api.notes).toEqual([
    "landed (on_trunk), then reverted on the trunk: its paths read as before it",
  ]);
});

test("fanout status: given a fresh branch with no commits of its own, when shown offline, then it is not mistaken for landed", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  git(cwd, "branch", "feature/a", "main");
  const { byId } = await status(cwd, "--offline");
  expect(byId.a).toMatchObject({ landed: null, branchExists: true });
  expect(byId.a.state).not.toBe("landed");
});

// ---------------------------------------------------------------------------
// worktree create | release

test("fanout worktree: given a planned slice, when created, released while dirty, then forced, then created again, then the worktree follows the branch, dirty state is recorded before removal, and nothing outside it is touched", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"]), slice("b", ["b.ts"])]);
  const wt = managedWt("a");
  const neighbour = path.join(testState, "worktrees", "app", "keep", "notes.txt");
  mkdirSync(path.dirname(neighbour), { recursive: true });
  writeFileSync(neighbour, "mine\n");

  const created = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(created.code, created.stderr + created.stdout).toBe(0);
  const scratch = path.join(testState, "scratch", "app", "a");
  expect(created.json().data).toMatchObject({
    slice: "a",
    branch: "feature/a",
    path: wt,
    scratch,
    mode: "new",
    created: true,
    head: git(cwd, "rev-parse", "main"),
  });
  expect(git(wt, "branch", "--show-current")).toBe("feature/a");
  // The scratch dir is outside the worktree: no git status entry, ignored or not.
  writeFileSync(path.join(scratch, "body.md"), "draft\n");
  expect(existsSync(path.join(wt, ".workit-scratch"))).toBe(false);
  expect(git(wt, "status", "--porcelain", "--ignored", "-uall")).toBe("");
  expect(rowsOf(cwd, "fanout.worktree.created")).toMatchObject([
    { fanout: "wave", slice: "a", branch: "feature/a", mode: "new", scratch },
  ]);

  const again = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(again.json().data).toMatchObject({ created: false, mode: "resume" });

  writeFileSync(path.join(wt, "a.ts"), "export const a = 1;\n");
  const refused = await run(cwd, ["fanout", "worktree", "release", "a", "--json"]);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("has 1 uncommitted change (?? a.ts)");
  expect(existsSync(path.join(wt, "a.ts"))).toBe(true);
  expect(rowsOf(cwd, "fanout.worktree.released")).toMatchObject([
    {
      slice: "a",
      outcome: "refused",
      uncommittedCount: 1,
      uncommitted: ["?? a.ts"],
      forced: false,
    },
  ]);

  const forced = await run(cwd, ["fanout", "worktree", "release", "a", "--force", "--json"]);
  expect(forced.code, forced.stderr + forced.stdout).toBe(0);
  expect(forced.json().data).toMatchObject({
    removed: true,
    dirty: ["?? a.ts"],
    forced: true,
    scratch: [scratch],
  });
  expect(existsSync(wt)).toBe(false);
  expect(existsSync(scratch)).toBe(false);
  expect(git(cwd, "worktree", "list")).not.toContain(wt);
  expect(git(cwd, "rev-parse", "--verify", "-q", "refs/heads/feature/a")).not.toBe("");
  expect(readFileSync(neighbour, "utf8")).toBe("mine\n");
  expect(rowsOf(cwd, "fanout.worktree.released").map((row) => row.outcome)).toEqual([
    "refused",
    "removed",
  ]);

  // Resume: commit on the branch elsewhere, then create again checks it out as it is.
  git(cwd, "switch", "-q", "feature/a");
  writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "feat: a");
  git(cwd, "switch", "-q", "main");
  const resumed = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(resumed.code, resumed.stderr + resumed.stdout).toBe(0);
  expect(resumed.json().data).toMatchObject({ mode: "resume", created: true, scratch });
  expect(existsSync(scratch)).toBe(true);
  expect(existsSync(path.join(wt, ".workit-scratch"))).toBe(false);
  expect(readFileSync(path.join(wt, "a.ts"), "utf8")).toBe("export const a = 2;\n");
  // A race attempt runs in the slice's worktree with the scratch its brief names.
  const attempt = await run(cwd, ["fanout", "brief", "a", "--attempt", "1", "--json"]);
  const attemptScratch = attempt.json().data.scratch;
  expect(attemptScratch).toBe(`${scratch}+try1`);
  mkdirSync(attemptScratch, { recursive: true });
  writeFileSync(path.join(attemptScratch, "draft.md"), "try 1\n");
  const clean = await run(cwd, ["fanout", "worktree", "release", "a"]);
  expect(clean.code, clean.stderr + clean.stdout).toBe(0);
  expect(clean.stdout).toContain(`removed scratch ${scratch}`);
  expect(clean.stdout).toContain(`removed scratch ${attemptScratch}`);
  expect(existsSync(scratch)).toBe(false);
  expect(existsSync(attemptScratch)).toBe(false);
});

test("fanout worktree: given a created slice, then its scratch is a 0700 dir outside the worktree; release keeps a symlink put in its place (never followed) and hands over a judge's in-tree .workit-scratch before the worktree goes", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"]), slice("b", ["b.ts"])]);
  const wt = managedWt("a");
  const scratch = path.join(testState, "scratch", "app", "a");
  expect((await run(cwd, ["fanout", "worktree", "create", "a", "--json"])).code).toBe(0);
  if (process.platform !== "win32") expect(statSync(scratch).mode & 0o777).toBe(0o700);
  // A judge's probes in the candidate worktree (info/exclude hides them).
  mkdirSync(path.join(wt, ".workit-scratch"));
  writeFileSync(path.join(wt, ".workit-scratch", "probe.txt"), "probe\n");
  // Someone swaps the scratch dir for a link to a directory outside the scratch root.
  const outside = path.join(root, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "keep.txt"), "keep\n");
  rmSync(scratch, { recursive: true });
  symlinkSync(outside, scratch, "junction");
  const released = await run(cwd, ["fanout", "worktree", "release", "a", "--json"]);
  expect(released.code, released.stderr + released.stdout).toBe(0);
  expect(released.json().data).toMatchObject({
    removed: true,
    dirty: [],
    scratch: [path.join(wt, ".workit-scratch")],
  });
  expect(existsSync(wt)).toBe(false);
  expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep\n");
  expect(lstatSync(scratch).isSymbolicLink()).toBe(true);
  // create refuses a scratch place it cannot own, before it makes anything.
  const refused = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain(`${scratch} is a symlink`);
  expect(existsSync(wt)).toBe(false);
  // Another slice of the same repo is unaffected and gets its own dir beside it.
  expect(
    (await run(cwd, ["fanout", "worktree", "create", "b", "--json"])).json().data,
  ).toMatchObject({
    scratch: path.join(testState, "scratch", "app", "b"),
  });
  expect((await run(cwd, ["fanout", "worktree", "release", "b", "--json"])).code).toBe(0);
  rmSync(scratch);
});

test("fanout worktree release: given a plain directory at the slice's path, when released, then it is refused and the directory is untouched", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  const wt = managedWt("a");
  mkdirSync(wt, { recursive: true });
  writeFileSync(path.join(wt, "precious.txt"), "keep\n");
  const result = await run(cwd, ["fanout", "worktree", "release", "a", "--force", "--json"]);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("is not a worktree of this repository");
  expect(readFileSync(path.join(wt, "precious.txt"), "utf8")).toBe("keep\n");

  const create = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(create.code).toBe(3);
  expect(create.json().error).toContain("exists and is not empty");
});

test("fanout worktree release: given a detached worktree someone else added at the slice's path, when released even with --force, then it is refused and kept; create refuses to adopt it", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  const wt = managedWt("a");
  git(cwd, "worktree", "add", "-q", "--detach", wt, "main");
  const release = await run(cwd, ["fanout", "worktree", "release", "a", "--force", "--json"]);
  expect(release.code).toBe(3);
  expect(release.json().error).toContain("was not made by workit fanout worktree create");
  expect(git(cwd, "worktree", "list")).toContain(wt);
  const create = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(create.code).toBe(3);
  expect(create.json().error).toContain("did not make for slice a");
});

test("fanout worktree release: given a worktree that was created and released, then a foreign detached worktree added at the same path with uncommitted work, when released with --force, then it is refused and the work is kept", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("b", ["b.ts"])]);
  const wt = managedWt("b");
  expect((await run(cwd, ["fanout", "worktree", "create", "b", "--json"])).code).toBe(0);
  expect((await run(cwd, ["fanout", "worktree", "release", "b", "--json"])).code).toBe(0);
  git(cwd, "worktree", "add", "-q", "--detach", wt, "main");
  writeFileSync(path.join(wt, "notes.txt"), "someone else's\n");
  const release = await run(cwd, ["fanout", "worktree", "release", "b", "--force", "--json"]);
  expect(release.code).toBe(3);
  expect(release.json().error).toContain("was not made by workit fanout worktree create");
  expect(readFileSync(path.join(wt, "notes.txt"), "utf8")).toBe("someone else's\n");
  expect(git(cwd, "worktree", "list")).toContain(wt);
});

test("fanout worktree release: given slice b's worktree removed by hand (no released row) and a foreign detached worktree added at the same path with uncommitted work, when released with --force, then it is refused and the work is kept; create refuses to adopt it", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("b", ["b.ts"])]);
  const wt = managedWt("b");
  expect((await run(cwd, ["fanout", "worktree", "create", "b", "--json"])).code).toBe(0);
  const row = rowsOf(cwd, "fanout.worktree.created").at(-1);
  expect(row?.adminId).toBe("b");
  git(cwd, "worktree", "remove", "--force", wt);
  // Same path, same admin dir name (git derives it from the path): only the
  // directory's identity tells the two worktrees apart.
  git(cwd, "worktree", "add", "-q", "--detach", wt, "main");
  expect(path.basename(git(wt, "rev-parse", "--absolute-git-dir"))).toBe("b");
  writeFileSync(path.join(wt, "notes.txt"), "someone else's\n");

  const release = await run(cwd, ["fanout", "worktree", "release", "b", "--force", "--json"]);
  expect(release.code).toBe(3);
  expect(release.json().error).toContain("was not made by workit fanout worktree create");
  expect(readFileSync(path.join(wt, "notes.txt"), "utf8")).toBe("someone else's\n");
  expect(git(cwd, "worktree", "list")).toContain(wt);
  const create = await run(cwd, ["fanout", "worktree", "create", "b", "--json"]);
  expect(create.code).toBe(3);
  expect(create.json().error).toContain("did not make for slice b");
});

test("fanout worktree release: given a created row written before worktree identity (no token), when released with --force, then it is refused and kept; without --force the clean worktree is released", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("b", ["b.ts"])]);
  const wt = managedWt("b");
  expect((await run(cwd, ["fanout", "worktree", "create", "b", "--json"])).code).toBe(0);
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  const file = ledger.value.path;
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .split("\n")
      .map((line) => {
        if (!line.includes('"fanout.worktree.created"')) return line;
        const { adminId: _id, adminIno: _ino, adminToken: _token, ...old } = JSON.parse(line);
        return JSON.stringify(old);
      })
      .join("\n"),
  );
  const forced = await run(cwd, ["fanout", "worktree", "release", "b", "--force", "--json"]);
  expect(forced.code).toBe(3);
  expect(forced.json().error).toContain("created before workit recorded worktree identity");
  expect(git(cwd, "worktree", "list")).toContain(wt);
  const plain = await run(cwd, ["fanout", "worktree", "release", "b", "--json"]);
  expect(plain.code, plain.stderr + plain.stdout).toBe(0);
  expect(existsSync(wt)).toBe(false);
});

test("fanout worktree release: given a filesystem without birth times that reuses the inode, when slice b's worktree is removed by hand and a foreign one re-added at its path, then only the admin dir token tells them apart: release --force refuses and keeps the work, while the real worktree still releases", async () => {
  const stat = worktreeDeps.stat;
  // Every admin dir looks alike: same inode, no birth time.
  worktreeDeps.stat = (file) => ({ ...stat(file), ino: 42n, birthtimeNs: 0n, birthtimeMs: 0n });
  cleanups.push(() => {
    worktreeDeps.stat = stat;
  });
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"]), slice("b", ["b.ts"])]);
  expect((await run(cwd, ["fanout", "worktree", "create", "a", "--json"])).code).toBe(0);
  expect((await run(cwd, ["fanout", "worktree", "release", "a", "--json"])).code).toBe(0);

  const wt = managedWt("b");
  expect((await run(cwd, ["fanout", "worktree", "create", "b", "--json"])).code).toBe(0);
  expect(rowsOf(cwd, "fanout.worktree.created").at(-1)).toMatchObject({
    adminId: "b",
    adminIno: "42",
    adminToken: expect.stringMatching(/^[0-9a-f]{32}$/),
  });
  git(cwd, "worktree", "remove", "--force", wt);
  git(cwd, "worktree", "add", "-q", "--detach", wt, "main");
  writeFileSync(path.join(wt, "notes.txt"), "someone else's\n");
  const release = await run(cwd, ["fanout", "worktree", "release", "b", "--force", "--json"]);
  expect(release.code).toBe(3);
  expect(release.json().error).toContain("was not made by workit fanout worktree create");
  expect(readFileSync(path.join(wt, "notes.txt"), "utf8")).toBe("someone else's\n");
});

test("fanout worktree: given a file at the slice's path, when created, then it is refused; given an empty directory there, it is used and recreated empty on release", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  const wt = managedWt("a");
  mkdirSync(path.dirname(wt), { recursive: true });
  writeFileSync(wt, "not a dir\n");
  const onFile = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(onFile.code).toBe(3);
  expect(onFile.json().error).toContain("is not a directory");
  rmSync(wt);
  mkdirSync(wt);
  expect((await run(cwd, ["fanout", "worktree", "create", "a", "--json"])).code).toBe(0);
  expect((await run(cwd, ["fanout", "worktree", "release", "a", "--json"])).code).toBe(0);
  expect(existsSync(wt)).toBe(true);
  expect(git(cwd, "worktree", "list")).not.toContain(wt);
});

test("fanout worktree create: given the slice branch is checked out in the main checkout, when created, then it is refused (never two workers on one branch)", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  git(cwd, "switch", "-q", "-c", "feature/a");
  const result = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("feature/a is checked out at");
  expect(existsSync(managedWt("a"))).toBe(false);
});

test("fanout worktree: given an unknown slice or a missing action, when run, then it is a usage error", async () => {
  const { root, cwd } = localRepo();
  await plan(cwd, root, [slice("a", ["a.ts"])]);
  const unknown = await run(cwd, ["fanout", "worktree", "create", "ghost", "--json"]);
  expect(unknown.code).toBe(2);
  expect(unknown.json().error).toBe("ghost: not a slice of fanout wave");
  const missing = await run(cwd, ["fanout", "worktree", "remove", "a", "--json"]);
  expect(missing.code).toBe(2);
});

/** A workspace monorepo: `@acme/lib` is packages/lib, linked from node_modules as bun and npm do. */
const workspaceRepo = (ignored = true) => {
  const repo = localRepo();
  const { cwd } = repo;
  writeFileSync(path.join(cwd, ".gitignore"), ignored ? "node_modules/\n" : "");
  const lib = path.join(cwd, "packages", "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(path.join(lib, "package.json"), '{"name":"@acme/lib","main":"index.js"}');
  writeFileSync(path.join(lib, "index.js"), "module.exports = 'main';\n");
  writeFileSync(path.join(lib, "cli.js"), "#!/usr/bin/env node\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "chore: lib");
  const modules = path.join(cwd, "node_modules");
  mkdirSync(path.join(modules, "@acme"), { recursive: true });
  mkdirSync(path.join(modules, ".bin"));
  mkdirSync(path.join(modules, "leftpad"));
  writeFileSync(path.join(modules, "leftpad", "package.json"), '{"name":"leftpad"}');
  writeFileSync(path.join(modules, "leftpad", "index.js"), "module.exports = 'pad';\n");
  symlinkSync("../../packages/lib", path.join(modules, "@acme", "lib"));
  symlinkSync("../@acme/lib/cli.js", path.join(modules, ".bin", "lib"));
  return repo;
};

test("fanout worktree create: given a workspace monorepo whose main checkout has node_modules, when a slice worktree is created, then its workspace packages and bins resolve inside the worktree, third-party packages are shared, and release removes the links without touching the main checkout's", async () => {
  const { root, cwd } = workspaceRepo();
  await plan(cwd, root, [slice("a", ["packages/lib/**"])]);
  const wt = managedWt("a");
  const created = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(created.code, created.stderr + created.stdout).toBe(0);
  expect(created.json().data.dependencies).toMatchObject({ dirs: ["node_modules"] });

  writeFileSync(path.join(wt, "packages", "lib", "index.js"), "module.exports = 'worktree';\n");
  const real = (file: string) => realpathSync(file);
  expect(real(Bun.resolveSync("@acme/lib", wt))).toBe(
    real(path.join(wt, "packages", "lib", "index.js")),
  );
  expect(real(path.join(wt, "node_modules", ".bin", "lib"))).toBe(
    real(path.join(wt, "packages", "lib", "cli.js")),
  );
  expect(real(Bun.resolveSync("leftpad", wt))).toBe(
    real(path.join(cwd, "node_modules", "leftpad", "index.js")),
  );
  expect(git(wt, "status", "--porcelain")).toBe("M packages/lib/index.js");
  git(wt, "checkout", "--", "packages/lib/index.js");

  const released = await run(cwd, ["fanout", "worktree", "release", "a", "--json"]);
  expect(released.code, released.stderr + released.stdout).toBe(0);
  expect(existsSync(wt)).toBe(false);
  expect(readFileSync(path.join(cwd, "node_modules", "leftpad", "index.js"), "utf8")).toBe(
    "module.exports = 'pad';\n",
  );
  expect(readFileSync(path.join(cwd, "packages", "lib", "index.js"), "utf8")).toBe(
    "module.exports = 'main';\n",
  );
});

test("fanout worktree create: given node_modules is not git-ignored, when created, then no links are made and a note says why", async () => {
  const { root, cwd } = workspaceRepo(false);
  await plan(cwd, root, [slice("a", ["packages/lib/**"])]);
  const created = await run(cwd, ["fanout", "worktree", "create", "a", "--json"]);
  expect(created.code, created.stderr + created.stdout).toBe(0);
  expect(created.json().data.dependencies).toBeNull();
  expect(existsSync(path.join(managedWt("a"), "node_modules"))).toBe(false);
  expect(created.json().data.notes.join("\n")).toContain("node_modules is not ignored by git");
});

test("fanout worktree create --deps link: given the main checkout's bun.lock differs from the worktree's, when created, then node_modules is not linked and the exact install command is printed; an identical lockfile still links", async () => {
  const { root, cwd } = workspaceRepo();
  writeFileSync(path.join(cwd, "bun.lock"), '{"lockfileVersion":1,"pi":"1.4.0"}\n');
  git(cwd, "add", "bun.lock");
  git(cwd, "commit", "-qm", "chore: lock");
  await plan(cwd, root, [slice("a", ["packages/lib/**"]), slice("b", ["b.ts"])]);
  const same = await run(cwd, ["fanout", "worktree", "create", "b", "--deps", "link", "--json"]);
  expect(same.code, same.stderr + same.stdout).toBe(0);
  expect(same.json().data).toMatchObject({
    dependencies: { dirs: ["node_modules"] },
    install: null,
  });

  // A stale main checkout: its working copy pins other versions than the slice's base.
  writeFileSync(path.join(cwd, "bun.lock"), '{"lockfileVersion":1,"pi":"0.85.0"}\n');
  const wt = managedWt("a");
  const json = await run(cwd, ["fanout", "worktree", "create", "a", "--deps", "link", "--json"]);
  expect(json.code, json.stderr + json.stdout).toBe(0);
  const install = `bun install --frozen-lockfile --cwd ${json.json().data.path}`;
  expect(json.json().data).toMatchObject({ dependencies: null, install });
  expect(existsSync(path.join(wt, "node_modules"))).toBe(false);
  const human = await run(cwd, ["fanout", "worktree", "create", "a", "--deps", "link"]);
  expect(human.stdout + human.stderr).toContain(install);
});

test("Given a TIMEBOX with a tool-call budget, When its stuck threshold is read, Then only the minutes count", () => {
  expect(timeboxMs("45 minutes, 80 tool calls")).toBe(45 * 60_000);
  expect(timeboxMs("80 tool calls, 45 minutes")).toBe(45 * 60_000);
  expect(timeboxMs("80 tool calls")).toBeNull();
  expect(timeboxMs("45 minutes")).toBe(45 * 60_000);
  expect(timeboxMs("2h")).toBe(2 * 3_600_000);
  expect(timeboxMs("1h30m")).toBe(90 * 60_000);
  expect(timeboxMs("45")).toBeNull();
  expect(timeboxMs(null)).toBeNull();
});
