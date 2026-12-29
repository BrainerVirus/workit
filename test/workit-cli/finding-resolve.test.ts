import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { subcommandHelp } from "@/packages/workit-cli/src/help";
import { findSubcommand, findVerb } from "@/packages/workit-cli/src/verbs/registry";
import { runTaskCommand } from "@/packages/workit-cli/src/task";
import { TaskStore, WorkitCore } from "@/packages/workit-core/src/core";
import { worktreeTree } from "@/packages/workit-core/src/git/rev";
import { appendObserved, ledgerPath, recordVerdict } from "@/packages/workit-core/src/ledger";
import { checkObservation } from "../workit-core/task-fixtures";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";

// #317: the finding round-trip in one turn: a dismissal or a deferral needs a
// reason, a fix a passing check.

const scope = { description: "checkout", paths: ["."], exclusions: [] };
const ref = { kind: "file", path: "src/retry.ts", digest: null };
const roots: string[] = [];
const remoteRepos: RemoteRepo[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const repo of remoteRepos.splice(0)) repo.cleanup();
});

const git = (root: string, args: string[]) =>
  spawnSync("git", args, { cwd: root, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });

const checkout = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-finding-resolve-"));
  roots.push(root);
  for (const args of [
    ["init", "-q", "-b", "feature/x"],
    ["config", "user.email", "t@e.invalid"],
    ["config", "user.name", "T"],
    ["commit", "-q", "--allow-empty", "-m", "base"],
  ])
    git(root, args);
  return root;
};

const cli = async (root: string, argv: string[]) => {
  let stdout = "";
  const code = await runTaskCommand([...argv, "--json"], {
    cwd: root,
    out: { write: (chunk) => void (stdout += chunk) },
    err: { write: () => {} },
  });
  return { code, json: () => JSON.parse(stdout) };
};

const payload = (value: Record<string, unknown>) => ["--payload", JSON.stringify(value)];

const recordFinding = async (root: string, extra: Record<string, unknown> = {}) => {
  const recorded = await cli(root, [
    "finding",
    "record",
    ...payload({
      claim: "retry loop swallows the timeout",
      consequence: "a hung call reads as success",
      scope,
      refs: [ref],
      ...extra,
    }),
  ]);
  expect(recorded.code, JSON.stringify(recorded.json())).toBe(0);
  return recorded.json().data.id as string;
};

const resolve = (root: string, findingId: string, disposition = "dismissed") =>
  cli(root, [
    "finding",
    "resolve",
    ...payload({ findingId, disposition, reason: "the loop already rethrows" }),
  ]);

/** A `workit check` the CLI observed on `root`'s current tree. */
const passCheck = (root: string, head?: string) => {
  const store = new TaskStore(root);
  const found = store.implicitTask({
    provenance: { kind: "host_observed", host: "workit_cli", session: null, workerId: null },
    create: false,
  });
  if (!found.ok || !found.data) throw new Error("no task");
  const currentHead = head ?? git(root, ["rev-parse", "HEAD"]).stdout.toString().trim();
  const recorded = new WorkitCore(store, {
    root,
    caller: { host: "workit_cli", actor: "cli" },
    capabilities: [],
    constraints: [],
    now: () => new Date().toISOString(),
  }).observeCheck({
    taskId: found.data.task.id,
    observation: checkObservation({ tree: worktreeTree(root)!.key, head: currentHead || null }),
  });
  if (!recorded.ok) throw new Error(recorded.error);
  return recorded.data.id;
};

test.each(["dismissed", "deferred"])(
  "Given a finding, When the lead resolves it as %s with a reason, Then it closes with no evidence or decision",
  async (disposition) => {
    const root = checkout();
    const resolved = await resolve(root, await recordFinding(root), disposition);
    expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
    expect(resolved.json().data.data).toMatchObject({
      disposition,
      resolution: { reason: "the loop already rethrows", evidenceIds: [], decisionIds: [] },
    });
  },
);

test("Given the example of `workit help finding resolve`, When it runs with the start of a finding's id, also from another branch, Then it resolves that finding", async () => {
  const entry = findVerb("finding")!;
  const help = subcommandHelp(entry, findSubcommand(entry, "resolve")!);
  const root = checkout();
  const id = await recordFinding(root);
  git(root, ["switch", "-q", "-c", "feature/y"]);
  const example = JSON.parse(/--payload '(.+)'$/u.exec(help.examples[0])![1]);
  expect(Object.keys(example)).toEqual(["findingId", "disposition", "reason"]);
  for (const key of Object.keys(example)) expect(help.summary).toContain(key);
  const short = id.slice(0, example.findingId.length);
  const resolved = await cli(root, [
    "finding",
    "resolve",
    ...payload({ ...example, findingId: short }),
  ]);
  expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
  expect(resolved.json().data).toMatchObject({ id, data: { disposition: "dismissed" } });
});

test("Given no check since the finding, When it is resolved as fixed, Then it is refused naming the command; after a passing check it closes citing it", async () => {
  const root = checkout();
  const findingId = await recordFinding(root);
  const refused = await resolve(root, findingId, "fixed");
  expect(refused.code).toBe(1);
  expect(refused.json()).toMatchObject({
    code: "permission_denied",
    error: expect.stringContaining("run `workit check <name>`"),
  });
  const checkId = passCheck(root);
  const fixed = await resolve(root, findingId, "fixed");
  expect(fixed.json().data.data.resolution.evidenceIds).toEqual([checkId]);
});

test("Given a finding in another branch's task of the checkout, When resolved without --task, Then it is routed to that task", async () => {
  const root = checkout();
  git(root, ["switch", "-q", "-c", "helper"]);
  const findingId = await recordFinding(root);
  git(root, ["switch", "-q", "feature/x"]);
  // feature/x's own task, the implicit one here, holds another finding.
  await recordFinding(root, { claim: "branch task finding" });
  const resolved = await resolve(root, findingId);
  expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
  expect(resolved.json().data.data.disposition).toBe("dismissed");
});

test("Given the retro's wrong finding payloads, When the CLI refuses them, Then each error prints one valid example payload for its action", async () => {
  const root = checkout();
  const findingId = await recordFinding(root);
  for (const [action, body] of [
    ["resolve", { id: findingId, resolution: "fixed" }],
    ["resolve", { findingId, disposition: "resolved", reason: "r" }],
    ["record", { severity: "high", title: "t", file: "src/a.ts", branch: "feature/x" }],
  ] as const) {
    const refused = await cli(root, ["finding", action, ...payload(body)]);
    expect(refused.code).toBe(1);
    const error = refused.json().error as string;
    expect(error).not.toContain("operation input is invalid");
    const example = JSON.parse(error.match(/Example: (\{.*\})$/u)![1]) as Record<string, unknown>;
    expect(example.action).toBe(action);
    expect(Object.keys(example)).toContain(action === "record" ? "claim" : "findingId");
    if (action === "resolve") expect(example).toMatchObject({ disposition: "fixed" });
  }
});

// #1005: a fix is a fact about the branch, not about one tree hash.
test("Given a finding resolved fixed with a passing check, When two more commits land and the check is re-recorded, Then it is not listed open and keeps its resolution", async () => {
  const root = checkout();
  const findingId = await recordFinding(root);
  const verified = passCheck(root);
  const resolved = await resolve(root, findingId, "fixed");
  expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
  for (const step of ["one", "two"]) {
    writeFileSync(path.join(root, "retry.ts"), `${step}\n`);
    git(root, ["add", "retry.ts"]);
    git(root, ["commit", "-q", "-m", step]);
    passCheck(root);
  }
  const open = await cli(root, ["finding", "list", "--status", "open"]);
  expect(open.json().data.findings).toEqual([]);
  const { taskId } = (await cli(root, ["finding", "list"])).json().data.findings[0];
  const inspected = await cli(root, ["task", "inspect", "--task", taskId, "--view", "full"]);
  const finding = inspected
    .json()
    .data.task.findings.find((entry: { id: string }) => entry.id === findingId);
  expect(finding.data).toMatchObject({
    disposition: "fixed",
    resolution: { evidenceIds: [verified] },
  });
});

/** Run `body` in a shell the host gave `env` (a child's session or agent id). */
const as = async <T>(env: Record<string, string>, body: () => Promise<T>): Promise<T> => {
  const saved = { ...process.env };
  delete process.env.WORKIT_AGENT_ID;
  Object.assign(process.env, env);
  try {
    return await body();
  } finally {
    for (const key of ["WORKIT_SESSION_ID", "WORKIT_AGENT_ID"])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  }
};

test.each([
  ["a host-derived child session", { WORKIT_SESSION_ID: "lead:child" }],
  ["a subagent on its lead's session", { WORKIT_SESSION_ID: "lead", WORKIT_AGENT_ID: "a1b2" }],
])(
  "Given %s, When it dismisses or defers the lead's finding, Then it is refused, --actor or not; its own it may dismiss, and the lead may do both",
  async (_who, child) => {
    const root = checkout();
    const lead = { WORKIT_SESSION_ID: "lead" };
    const [first, second] = await as(lead, async () => [
      await recordFinding(root),
      await recordFinding(root, { claim: "another" }),
    ]);
    const own = await as(child, () => recordFinding(root, { claim: "the child's" }));
    await as(child, async () => {
      for (const disposition of ["dismissed", "deferred"]) {
        const refused = await resolve(root, first, disposition);
        expect(refused.code).toBe(1);
        expect(refused.json()).toMatchObject({
          code: "permission_denied",
          error: expect.stringContaining("the lead resolves it"),
        });
      }
      const posing = await cli(root, [
        "finding",
        "resolve",
        "--actor",
        "lead",
        ...payload({ findingId: first, disposition: "dismissed", reason: "no" }),
      ]);
      expect(posing.code).toBe(1);
      expect((await resolve(root, own)).code).toBe(0);
    });
    await as(lead, async () => {
      expect((await resolve(root, first, "dismissed")).code).toBe(0);
      expect((await resolve(root, second, "deferred")).code).toBe(0);
    });
  },
);

// #1428: a merged PR named by a finding (or whose verdict lists the finding as gone)
// closes it as fixed with the merged PR recorded as proof, even from a stale main checkout.
test("Given a merged PR that a finding names, When resolved as fixed, Then it closes recording the merged PR as proof", async () => {
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  const findingId = await recordFinding(repo.cwd, {
    claim: "timeout swallowed in retry loop (fixed in #42)",
  });
  // Before PR #42 merges, resolving as fixed without a check is refused.
  const beforeMerge = await resolve(repo.cwd, findingId, "fixed");
  expect(beforeMerge.code).toBe(1);

  // Remote main advances via PR #42 while local main stays behind.
  const mergeSha = repo.pushFromElsewhere("main");
  const merged = appendObserved(
    repo.cwd,
    {
      type: "pr.merged",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/retry-timeout",
      head: mergeSha,
      pr: 42,
      base: "main",
      mergeSha,
      method: "squash",
      verdictId: null,
      review: "verified",
      lane: "focused",
    },
    { now: new Date(Date.now() + 2_000) },
  );
  expect(merged.ok).toBe(true);
  if (!merged.ok) throw new Error(merged.error);

  const fixed = await cli(repo.cwd, [
    "finding",
    "resolve",
    ...payload({ findingId, disposition: "fixed", reason: "merged in #42" }),
  ]);
  expect(fixed.code, JSON.stringify(fixed.json())).toBe(0);
  expect(fixed.json().data.data).toMatchObject({
    disposition: "fixed",
    resolution: {
      reason: "merged in #42",
      evidenceIds: [],
      mergedPr: { pr: 42, mergeSha, rowId: String(merged.value.id) },
    },
  });
});

test("Given a merged PR whose verdict names an open finding, When resolved as fixed, Then it closes with that merged PR as proof", async () => {
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  const findingId = await recordFinding(repo.cwd, {
    claim: "missing validation on header",
  });
  // Record the verifier's verdict on the PR branch, then return to stale main.
  repo.git("switch", "-q", "-c", "fix/header");
  repo.write("header.ts", "export const ok = true;\n");
  repo.git("add", "header.ts");
  repo.git("commit", "-q", "-m", "fix: validate header");
  const prHead = repo.git("rev-parse", "HEAD");
  const future = new Date(Date.now() + 2_000);
  const verdict = recordVerdict(
    {
      cwd: repo.cwd,
      actor: { host: "workit_cli", session: "verifier-1", agentId: null },
      now: future,
    },
    {
      kind: "review",
      result: "verified",
      how: `verified fix; finding ${findingId.slice(0, 8)} is gone`,
    },
  );
  expect(verdict.ok, verdict.ok ? "" : verdict.error).toBe(true);
  if (!verdict.ok) throw new Error(verdict.error);
  repo.git("switch", "-q", "main");
  const mergeSha = repo.pushFromElsewhere("main");
  const merged = appendObserved(
    repo.cwd,
    {
      type: "pr.merged",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/header",
      head: prHead,
      pr: 77,
      base: "main",
      mergeSha,
      method: "squash",
      verdictId: verdict.value.id,
      review: "verified",
      lane: "focused",
    },
    { now: future },
  );
  expect(merged.ok).toBe(true);
  if (!merged.ok) throw new Error(merged.error);

  const fixed = await cli(repo.cwd, [
    "finding",
    "resolve",
    ...payload({ findingId, disposition: "fixed", reason: "merged in #77" }),
  ]);
  expect(fixed.code, JSON.stringify(fixed.json())).toBe(0);
  expect(fixed.json().data.data.resolution).toMatchObject({
    evidenceIds: [],
    mergedPr: { pr: 77, mergeSha, rowId: String(merged.value.id) },
  });
});

// #1428: a check run on an older tree (local main behind the fixing merge / origin/main)
// must not close a finding; syncing main and re-running the check on the updated tree does.
test("Given a check run on an older tree than the fixing merge on main, When resolved as fixed, Then it refuses until main is synced and checked", async () => {
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  const findingId = await recordFinding(repo.cwd, {
    claim: "parser drops trailing blank line",
  });
  const mergeSha = repo.pushFromElsewhere("main");
  const merged = appendObserved(
    repo.cwd,
    {
      type: "pr.merged",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/parser-blank",
      head: mergeSha,
      pr: 88,
      base: "main",
      mergeSha,
      method: "squash",
      verdictId: null,
      review: "verified",
      lane: "focused",
    },
    { now: new Date(Date.now() + 2_000) },
  );
  expect(merged.ok).toBe(true);

  // Run a passing check on the OLD local main (before `workit git sync`).
  passCheck(repo.cwd);
  const refused = await cli(repo.cwd, [
    "finding",
    "resolve",
    ...payload({ findingId, disposition: "fixed", reason: "mended in #88" }),
  ]);
  expect(refused.code).toBe(1);
  expect(refused.json()).toMatchObject({
    code: "permission_denied",
    error: expect.stringContaining("older tree"),
  });
  expect(refused.json().error).toContain("workit git sync");

  // Sync local main to origin/main, run a check on the updated tree, then resolve.
  let out = "";
  const io: Partial<Io> = {
    cwd: repo.cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "lead-1" },
    stdout: (chunk) => void (out += chunk),
    stderr: () => {},
  };
  expect(await main(["git", "sync"], io), out).toBe(0);
  expect(repo.git("rev-parse", "HEAD")).toBe(mergeSha);
  const freshCheckId = passCheck(repo.cwd);
  const resolved = await cli(repo.cwd, [
    "finding",
    "resolve",
    ...payload({ findingId, disposition: "fixed", reason: "verified on synced main" }),
  ]);
  expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
  expect(resolved.json().data.data.resolution.evidenceIds).toEqual([freshCheckId]);
});

test("Given a PR merged before a finding was recorded, even with later pr.status and delivery.verified rows, When resolved as fixed, Then it is refused", async () => {
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  const mergeSha = repo.pushFromElsewhere("main");
  const past = new Date(Date.now() - 60_000);
  const merged = appendObserved(
    repo.cwd,
    {
      type: "pr.merged",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/earlier",
      head: mergeSha,
      pr: 55,
      base: "main",
      mergeSha,
      method: "squash",
      verdictId: null,
      review: "verified",
      lane: "focused",
    },
    { now: past },
  );
  expect(merged.ok).toBe(true);

  const findingId = await recordFinding(repo.cwd, {
    claim: "regression introduced by #55",
  });

  // Bare pre-finding pr.merged must not count as proof.
  expect((await resolve(repo.cwd, findingId, "fixed")).code).toBe(1);

  // Later pr.status / delivery.verified observations must not advance the PR's merge timestamp.
  const future = new Date(Date.now() + 2_000);
  appendObserved(
    repo.cwd,
    {
      type: "pr.status",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/earlier",
      pr: 55,
      state: "merged",
    },
    { now: future },
  );
  appendObserved(
    repo.cwd,
    {
      type: "delivery.verified",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/earlier",
      pr: 55,
      expect: "merged",
    },
    { now: new Date(Date.now() + 3_000) },
  );
  expect((await resolve(repo.cwd, findingId, "fixed")).code).toBe(1);
});

test("Given a post-finding pr.merged followed by delivery.verified without mergeSha, When resolved as fixed, Then mergeSha and pr.merged rowId are preserved", async () => {
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  const findingId = await recordFinding(repo.cwd, {
    claim: "timeout bug fixed in #61",
  });
  const mergeSha = repo.pushFromElsewhere("main");
  const merged = appendObserved(
    repo.cwd,
    {
      type: "pr.merged",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/timeout-61",
      head: mergeSha,
      pr: 61,
      base: "main",
      mergeSha,
      method: "squash",
      verdictId: null,
      review: "verified",
      lane: "focused",
    },
    { now: new Date(Date.now() + 2_000) },
  );
  expect(merged.ok).toBe(true);
  if (!merged.ok) throw new Error(merged.error);

  appendObserved(
    repo.cwd,
    {
      type: "delivery.verified",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/timeout-61",
      pr: 61,
      expect: "merged",
    },
    { now: new Date(Date.now() + 3_000) },
  );

  const fixed = await cli(repo.cwd, [
    "finding",
    "resolve",
    ...payload({ findingId, disposition: "fixed", reason: "merged in #61" }),
  ]);
  expect(fixed.code, JSON.stringify(fixed.json())).toBe(0);
  expect(fixed.json().data.data.resolution.mergedPr).toEqual({
    pr: 61,
    mergeSha,
    rowId: String(merged.value.id),
  });
});

test("Given merged PR #1 and a finding naming #10, or a spoofed non-CLI pr.merged row, When resolved as fixed, Then both are refused", async () => {
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  const findingId = await recordFinding(repo.cwd, {
    claim: "needs fix in #10",
  });
  const mergeSha = repo.pushFromElsewhere("main");
  const future = new Date(Date.now() + 2_000);
  appendObserved(
    repo.cwd,
    {
      type: "pr.merged",
      actor: { host: "workit_cli", session: "lead-1", agentId: null },
      branch: "fix/pr-1",
      head: mergeSha,
      pr: 1,
      base: "main",
      mergeSha,
      method: "squash",
      verdictId: null,
      review: "verified",
      lane: "focused",
    },
    { now: future },
  );
  // #1 must not match #10.
  expect((await resolve(repo.cwd, findingId, "fixed")).code).toBe(1);

  // A non-CLI (agent_asserted) pr.merged row for #10 must be ignored.
  const file = ledgerPath(repo.cwd);
  expect(file.ok).toBe(true);
  if (!file.ok) throw new Error(file.error);
  appendFileSync(
    file.value,
    `${JSON.stringify({
      v: 1,
      id: "spoofed-row-10",
      at: future.toISOString(),
      type: "pr.merged",
      observer: "agent_asserted",
      actor: { host: "claude_code", session: "lead-1", agentId: null },
      branch: "fix/pr-10",
      head: mergeSha,
      pr: 10,
      base: "main",
      mergeSha,
    })}\n`,
  );
  expect((await resolve(repo.cwd, findingId, "fixed")).code).toBe(1);
});

test("Given a check behind fetched origin/main without a pr.merged row, or behind HEAD after an empty commit, When resolved as fixed, Then both are refused", async () => {
  // 1. Local main strictly behind fetched origin/main (no pr.merged row in ledger).
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  const mainFinding = await recordFinding(repo.cwd, {
    claim: "stale main check must not close finding",
  });
  repo.pushFromElsewhere("main");
  repo.git("fetch", "-q", "origin", "main");
  passCheck(repo.cwd);
  const behindRemote = await cli(repo.cwd, [
    "finding",
    "resolve",
    ...payload({ findingId: mainFinding, disposition: "fixed", reason: "checked stale main" }),
  ]);
  expect(behindRemote.code).toBe(1);
  expect(behindRemote.json().error).toContain("behind origin/main");
  expect(behindRemote.json().error).toContain("workit git sync");

  // 2. Check recorded on an older commit than HEAD (same tree via empty commit).
  const root = checkout();
  const branchFinding = await recordFinding(root, {
    claim: "older commit check must not close finding",
  });
  passCheck(root);
  git(root, ["commit", "-q", "--allow-empty", "-m", "chore: bump head"]);
  const behindHead = await cli(root, [
    "finding",
    "resolve",
    ...payload({ findingId: branchFinding, disposition: "fixed", reason: "checked older head" }),
  ]);
  expect(behindHead.code).toBe(1);
  expect(behindHead.json().error).toContain("older commit");
});
