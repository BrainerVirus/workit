import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TaskStore,
  WorkitCore,
  newId,
  success,
  type NativeWorkerVerifier,
  type ContractResult,
  type OperationContext,
} from "@/packages/workit-core/src/core";
import {
  authorizeAction,
  parseBindingLine,
  repoIdentity,
  resolveChild,
} from "@/packages/workit-core/src/core/lineage";
import {
  taskRecordSchema,
  type WorkerBinding,
} from "@/packages/workit-core/src/core/task-contract";
import { bindingLine } from "@/packages/workit-core/src/core/worker-binding";
import { caller, scope, taskStartRequest } from "./task-fixtures";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

// #1205 slice 1: a bound worker or judge reaches its task from any worktree of
// the repository; without a binding everything behaves as before.

setDefaultTimeout(spawnHeavyTimeout());

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

/** A repository with its main checkout and a sibling worktree on its own branch. */
const repository = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "workit-lineage-")));
  dirs.push(base);
  const main = join(base, "main");
  const sibling = join(base, "sibling");
  git(base, "init", "-q", "-b", "main", main);
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
  ])
    git(main, "config", key, value);
  writeFileSync(join(main, "README.md"), "# app\n");
  git(main, "add", "-A");
  git(main, "commit", "-qm", "chore: base");
  git(main, "worktree", "add", "-q", "-b", "feature/worker", sibling);
  return { main, sibling };
};

const verifier: NativeWorkerVerifier = {
  verifyWorker: ({ expected, caller: actualCaller }) =>
    success(null, null, {
      kind: "host_observed",
      host: actualCaller.host,
      session: expected.session,
      workerId: expected.workerId,
    }),
};

const context = (root: string, options: Partial<OperationContext> = {}): OperationContext => ({
  root,
  caller: caller({ actor: "lead" }),
  capabilities: [],
  constraints: [],
  now: "2026-01-01T00:00:00Z",
  nativeWorker: verifier,
  ...options,
});

const ok = <T>(result: ContractResult<T>): T => {
  if (!result.ok) throw new Error(result.error);
  return result.data;
};
const idOf = (result: ContractResult<unknown>): string => (ok(result) as { id: string }).id;

/** The lead's task in `main`, with worker W assigned and running as `worker-session`. */
const leadTask = (main: string) => {
  const store = new TaskStore(main);
  const lead = new WorkitCore(store, context(main));
  const startTask = () =>
    idOf(
      lead.task(
        taskStartRequest({
          expectedWorkspaceRevision: ok(store.readWorkspace())?.revision ?? null,
        }),
      ),
    );
  const runWorker = (taskId: string, session: string) => {
    const task = ok(store.readTask(taskId));
    const workspace = ok(store.readWorkspace())!;
    const workerId = idOf(
      lead.worker({
        schemaVersion: 1,
        action: "assign",
        taskId,
        expectedRevision: task.revision,
        expectedWorkspaceRevision: workspace.revision,
        assignment: {
          role: "implementer",
          objective: "build the slice",
          scope: scope({ paths: ["src"] }),
          decisionIds: [],
          requirementIds: [],
          candidateId: null,
          stoppingCondition: "report the result",
        },
      }),
    );
    const now = ok(store.readTask(taskId));
    ok(
      lead.observeWorkerLifecycle({
        taskId,
        workerId,
        expectedRevision: now.revision,
        expectedWorkspaceRevision: ok(store.readWorkspace())!.revision,
        state: "running",
        session: { kind: "host", host: "workit_cli", handle: session },
        observation: { event: "worker-started" },
      }),
    );
    return workerId;
  };
  const taskId = startTask();
  const workerId = runWorker(taskId, "worker-session");
  return { store, lead, taskId, workerId, startTask, runWorker };
};

const repoOf = (root: string) => repoIdentity(ok(new TaskStore(root).location()));

const binding = (overrides: Partial<WorkerBinding>): WorkerBinding => ({
  v: 1,
  workerId: "",
  taskKey: null,
  repo: "",
  role: "implementer",
  lead: "lead",
  ...overrides,
});

const report = (workerId: string, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  action: "report",
  workerId,
  report: { outcome: "completed", summary: "done", evidenceIds: [], findingIds: [] },
  ...extra,
});

test("repoIdentity: given the main checkout and a sibling worktree, then both name one repository; another clone differs", () => {
  const { main, sibling } = repository();
  const other = repository();
  expect(repoOf(main)).toMatch(/^[0-9a-f]{16}$/u);
  expect(repoOf(sibling)).toBe(repoOf(main));
  expect(repoOf(other.main)).not.toBe(repoOf(main));
});

test("lineage: given worker W bound to repo R, when W reports from a sibling worktree of R, then the report resolves and is recorded; unbound, the same call is refused as before", () => {
  const { main, sibling } = repository();
  const { store, taskId, workerId } = leadTask(main);
  const as = { caller: caller({ actor: "worker-session" }), workerId };

  const unbound = new WorkitCore(new TaskStore(sibling), context(sibling, as));
  expect(unbound.worker(report(workerId, { taskId }))).toMatchObject({
    ok: false,
    code: "not_found",
    error: `task ${taskId} belongs to another checkout of this repository; run there, or move it here with \`workit task adopt ${taskId}\``,
  });

  const bound = binding({ workerId, taskKey: taskId, repo: repoOf(main) });
  const worker = new WorkitCore(
    new TaskStore(sibling),
    context(sibling, { ...as, binding: bound }),
  );
  expect(worker.worker(report(workerId))).toMatchObject({
    ok: true,
    data: { id: workerId, data: { report: { summary: "done" } } },
  });
  const recorded = ok(store.readTask(taskId)).workers.find((entry) => entry.id === workerId);
  expect(recorded?.data.report).toMatchObject({ outcome: "completed", summary: "done" });
});

test("lineage: given a sibling-worktree bound worker, when it calls a task verb other than report, record or inspect, then it is refused; record and inspect resolve", () => {
  const { main, sibling } = repository();
  const { taskId, workerId } = leadTask(main);
  const worker = new WorkitCore(
    new TaskStore(sibling),
    context(sibling, {
      caller: caller({ actor: "worker-session" }),
      binding: binding({ workerId, taskKey: taskId, repo: repoOf(main) }),
    }),
  );

  expect(worker.task({ schemaVersion: 1, action: "inspect" })).toMatchObject({ ok: true });
  expect(
    worker.finding({
      schemaVersion: 1,
      action: "record",
      claim: "an edge case is unhandled",
      consequence: "a crash",
      scope: scope({ paths: ["src"] }),
      candidateId: null,
      refs: [{ kind: "file", path: "src/a.ts", digest: null }],
    }),
  ).toMatchObject({ ok: true });
  for (const request of [
    { schemaVersion: 1, action: "pause", reason: "waiting" },
    { schemaVersion: 1, action: "progress", summary: "half way" },
  ]) {
    const refused = worker.task(request);
    expect(refused).toMatchObject({ ok: false, code: "permission_denied" });
    expect(refused.ok ? "" : refused.error).toEndWith(
      `report instead with \`workit worker report ${workerId} --task ${taskId}\``,
    );
  }
});

test("lineage: given a judge binding (reviewer, synthetic worker id) on the lead's task, when it records a finding and reports, then both resolve; a task lifecycle call is refused", () => {
  const { main, sibling } = repository();
  const { store, taskId } = leadTask(main);
  const judgeId = newId();
  const judgeCaller = caller({ actor: "judge-session" });
  const judge = new WorkitCore(
    new TaskStore(sibling),
    context(sibling, {
      caller: judgeCaller,
      binding: binding({
        workerId: judgeId,
        taskKey: taskId,
        repo: repoOf(main),
        role: "reviewer",
      }),
    }),
  );

  const findingId = idOf(
    judge.finding({
      schemaVersion: 1,
      action: "record",
      claim: "the diff misses a case",
      consequence: "a crash",
    }),
  );
  const reported = judge.worker(
    report(judgeId, {
      report: {
        outcome: "completed",
        summary: "verified",
        findingIds: [findingId],
      },
    }),
  );
  expect(reported).toMatchObject({
    ok: true,
    data: {
      id: judgeId,
      data: {
        state: "stopped",
        assignment: { role: "reviewer" },
        session: { handle: "judge-session" },
        report: { summary: "verified", findingIds: [findingId], evidenceIds: [] },
        binding: { workerId: judgeId, taskKey: taskId, repo: repoOf(main), role: "reviewer" },
      },
    },
  });
  expect(ok(store.readTask(taskId)).workers.map((entry) => entry.id)).toContain(judgeId);
  // A repeat report replaces its own row instead of adding one and still keeps its binding.
  expect(judge.worker(report(judgeId))).toMatchObject({
    ok: true,
    data: {
      id: judgeId,
      data: { binding: { workerId: judgeId, taskKey: taskId, role: "reviewer" } },
    },
  });
  expect(ok(store.readTask(taskId)).workers.filter((entry) => entry.id === judgeId)).toHaveLength(
    1,
  );

  for (const request of [
    { schemaVersion: 1, action: "close", outcome: "verified", summary: "done" },
    { schemaVersion: 1, action: "pause", reason: "waiting" },
  ])
    expect(judge.task(request)).toMatchObject({ ok: false, code: "permission_denied" });
  expect(judge.isDelegatedCaller()).toBe(true);
});

test("lineage: given a judge binding whose session is the lead's own, when it reports, then it is refused, naming the reviewer subagent to spawn, and no judge row is written", () => {
  const { main } = repository();
  const { store, taskId } = leadTask(main);
  const judgeId = newId();
  const selfJudge = new WorkitCore(
    store,
    context(main, {
      binding: binding({
        workerId: judgeId,
        taskKey: taskId,
        repo: repoOf(main),
        role: "reviewer",
      }),
    }),
  );
  const refused = selfJudge.worker(report(judgeId));
  expect(refused).toMatchObject({ ok: false, code: "permission_denied" });
  expect(refused.ok ? "" : refused.error).toEndWith(
    "spawn a reviewer or verifier subagent (workit-verifier, workit-reviewer) to judge and report",
  );
  expect(ok(store.readTask(taskId)).workers.map((entry) => entry.id)).not.toContain(judgeId);
});

test("lineage: given a closed task, when a judge reports on it, then it is refused as worker is not active and the closed record is unchanged", () => {
  const { main } = repository();
  const { store, lead, taskId, workerId } = leadTask(main);
  const before = ok(store.readTask(taskId));
  ok(
    lead.worker({
      schemaVersion: 1,
      action: "cancel",
      taskId,
      expectedRevision: before.revision,
      expectedWorkspaceRevision: ok(store.readWorkspace())!.revision,
      workerId,
      reason: "not needed",
    }),
  );
  ok(lead.task({ schemaVersion: 1, action: "close", taskId, outcome: "stopped", summary: "done" }));
  const closed = ok(store.readTask(taskId));
  expect(closed.status).toBe("closed");

  const judgeId = newId();
  const judge = new WorkitCore(
    store,
    context(main, {
      caller: caller({ actor: "judge-session" }),
      binding: binding({
        workerId: judgeId,
        taskKey: taskId,
        repo: repoOf(main),
        role: "reviewer",
      }),
    }),
  );
  expect(judge.worker(report(judgeId))).toMatchObject({
    ok: false,
    code: "permission_denied",
    error: "worker is not active",
  });
  expect(ok(store.readTask(taskId)).revision).toBe(closed.revision);
});

test("lineage: given a binding whose repo differs from the store's, when it reports, then permission_denied names the repository mismatch and ends in the retry that passes", () => {
  const { main } = repository();
  const { taskId, workerId } = leadTask(main);
  const foreign = "0123456789abcdef";
  const worker = new WorkitCore(
    new TaskStore(main),
    context(main, {
      caller: caller({ actor: "worker-session" }),
      workerId,
      binding: binding({ workerId, taskKey: taskId, repo: foreign }),
    }),
  );
  const refused = worker.worker(report(workerId));
  expect(refused).toMatchObject({ ok: false, code: "permission_denied" });
  const text = refused.ok ? "" : refused.error;
  expect(text).toContain(`repository ${foreign}`);
  expect(text).toContain(`repository ${repoOf(main)}`);
  expect(text).toEndWith(`\`workit worker report ${workerId} --task ${taskId}\``);
});

test("lineage: given worker W2 bound to task B, when it reports into task A, then it is refused naming its own task", () => {
  const { main } = repository();
  const { taskId: taskA, startTask, runWorker } = leadTask(main);
  const taskB = startTask();
  const w2 = runWorker(taskB, "w2-session");
  const worker = new WorkitCore(
    new TaskStore(main),
    context(main, {
      caller: caller({ actor: "w2-session" }),
      binding: binding({ workerId: w2, taskKey: taskB, repo: repoOf(main) }),
    }),
  );
  const refused = worker.worker(report(w2, { taskId: taskA }));
  expect(refused).toMatchObject({ ok: false, code: "permission_denied" });
  expect(refused.ok ? "" : refused.error).toBe(
    `worker ${w2} is bound to task ${taskB}, not ${taskA}: address your own task, e.g. \`workit worker report ${w2} --task ${taskB}\``,
  );
  expect(worker.worker(report(w2))).toMatchObject({ ok: true, data: { id: w2 } });
});

test("lineage: given a ledger row written without a binding, when it is read, listed and reported on, then it parses and the refusals are the pre-binding ones", () => {
  const { main } = repository();
  const { store, lead, taskId, workerId } = leadTask(main);
  const task = ok(store.readTask(taskId));
  expect(task.workers.every((entry) => !("binding" in entry.data))).toBe(true);
  expect(taskRecordSchema.safeParse(task).success).toBe(true);
  expect(ok(store.listTasks()).map((entry) => entry.id)).toContain(taskId);

  expect(lead.worker(report(workerId, { taskId }))).toMatchObject({
    ok: false,
    code: "permission_denied",
    error: "workers can submit only their own report",
  });
  const other = new WorkitCore(
    store,
    context(main, { caller: caller({ actor: "worker-session" }), workerId }),
  );
  expect(other.worker(report(newId(), { taskId }))).toMatchObject({
    ok: false,
    code: "permission_denied",
    error: "workers can submit only their own report",
  });
  expect(other.worker(report(workerId, { taskId }))).toMatchObject({ ok: true });

  // A row that carries a binding still parses; an unknown worker field does not.
  const withBinding = structuredClone(ok(store.readTask(taskId)));
  const bound = binding({ workerId, taskKey: taskId, repo: repoOf(main) });
  (withBinding.workers[0].data as Record<string, unknown>).binding = bound;
  expect(taskRecordSchema.safeParse(withBinding).success).toBe(true);
  (withBinding.workers[0].data as Record<string, unknown>).other = true;
  expect(taskRecordSchema.safeParse(withBinding).success).toBe(false);
});

test("parseBindingLine: given a prompt with one BINDING line it round-trips; quoted/fenced citations are ignored; two distinct unquoted lines fail closed", () => {
  const one = binding({ workerId: "slice-a", taskKey: newId(), repo: "0123456789abcdef" });
  const two = binding({ workerId: "slice-b", repo: "0123456789abcdef" });
  expect(parseBindingLine(`WORKER: slice-a\n${bindingLine(one)}\nGOAL: x`)).toEqual(one);
  expect(parseBindingLine(`${bindingLine(one)}\n  ${bindingLine(one)}`)).toEqual(one);
  expect(parseBindingLine("WORKER: slice-a")).toBeNull();
  expect(parseBindingLine("BINDING: not-json")).toBeNull();
  expect(parseBindingLine(`BINDING: ${Buffer.from('{"v":2}').toString("base64url")}`)).toBeNull();

  // Fenced code blocks and `>` quotes are ignored so cited bindings cannot spoil a real binding.
  expect(
    parseBindingLine(
      `${bindingLine(one)}\n\n\`\`\`\n${bindingLine(two)}\n\`\`\`\n> ${bindingLine(two)}\n`,
    ),
  ).toEqual(one);
  expect(parseBindingLine(`~~~\n${bindingLine(two)}\n~~~\n> ${bindingLine(one)}`)).toBeNull();

  // Two distinct unquoted BINDING: lines fail closed (never null -> lead promotion).
  const conflict = parseBindingLine(`${bindingLine(one)}\n${bindingLine(two)}`);
  expect(conflict).toMatchObject({ kind: "refused", code: "permission_denied" });
  const injectedGarbage = parseBindingLine(`${bindingLine(one)}\nBINDING: garbage`);
  expect(injectedGarbage).toMatchObject({ kind: "refused", code: "permission_denied" });

  // Passing a conflict binding to resolveChild with workerId: null refuses instead of promoting to lead.
  const { main } = repository();
  const store = new TaskStore(main);
  const started = new WorkitCore(store, context(main)).task(
    taskStartRequest({ expectedWorkspaceRevision: ok(store.readWorkspace())?.revision ?? null }),
  );
  const task = ok(store.readTask(idOf(started)));
  const lineage = resolveChild({
    binding: conflict,
    workerId: null,
    repo: repoIdentity(ok(store.location())),
    task,
    workspaceId: task.workspaceId,
    actor: "judge-session",
  });
  expect(lineage).toMatchObject({ kind: "refused", code: "permission_denied" });
  expect(authorizeAction(lineage, "task.close")).toMatchObject({
    ok: false,
    code: "permission_denied",
  });
});

test("bindWorker: given an assigned implementer worker, when core binds it, then the binding persists; a judge or mismatched role/session is never bound as a worker", () => {
  const { main } = repository();
  const { store, lead, taskId, workerId, runWorker } = leadTask(main);
  const repo = repoOf(main);
  const implBinding = binding({ workerId, taskKey: taskId, repo, role: "implementer" });

  // Wrong role (reviewer binding onto an implementer worker) is refused.
  expect(
    lead.bindWorker(taskId, workerId, binding({ ...implBinding, role: "reviewer" })),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  // Wrong repository or mismatched workerId is refused.
  expect(
    lead.bindWorker(taskId, workerId, binding({ ...implBinding, repo: "0123456789abcdef" })),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  expect(
    lead.bindWorker(taskId, workerId, binding({ ...implBinding, workerId: newId() })),
  ).toMatchObject({ ok: false, code: "invalid_input" });

  // Happy path: binds the worker and updates scopeDescription atomically, and is idempotent.
  const bound = ok(
    lead.bindWorker(taskId, workerId, implBinding, { scopeDescription: "WORKTREE: /tmp/slice-a" }),
  );
  expect(bound.data.binding).toEqual(implBinding);
  expect(bound.data.assignment.scope.description).toBe("WORKTREE: /tmp/slice-a");
  const revAfterBind = ok(store.readTask(taskId)).revision;
  expect(
    lead.bindWorker(taskId, workerId, implBinding, { scopeDescription: "WORKTREE: /tmp/slice-a" }),
  ).toMatchObject({ ok: true, revision: revAfterBind });

  // Replacing an existing binding with a different lead is refused.
  expect(
    lead.bindWorker(taskId, workerId, binding({ ...implBinding, lead: "other-lead" })),
  ).toMatchObject({ ok: false, code: "permission_denied" });

  // Register a judge, then verify neither the judge row nor another worker sharing the judge's session can be bound as an implementer.
  const judgeId = newId();
  const judgeBinding = binding({ workerId: judgeId, taskKey: taskId, repo, role: "reviewer" });
  ok(
    lead.registerJudge(taskId, judgeBinding, {
      kind: "host",
      host: "workit_cli",
      handle: "lead:ses-judge",
    }),
  );
  expect(
    lead.bindWorker(taskId, judgeId, binding({ ...judgeBinding, role: "implementer" })),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  expect(lead.bindWorker(taskId, judgeId, judgeBinding)).toMatchObject({
    ok: false,
    code: "permission_denied",
  });

  const collisionWorker = runWorker(taskId, "ses-judge");
  expect(
    lead.bindWorker(
      taskId,
      collisionWorker,
      binding({ workerId: collisionWorker, taskKey: taskId, repo, role: "implementer" }),
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  // Even with lead: null, binding a worker whose session belongs to a registered judge is refused.
  expect(
    lead.bindWorker(
      taskId,
      collisionWorker,
      binding({
        workerId: collisionWorker,
        taskKey: taskId,
        repo,
        role: "implementer",
        lead: null,
      }),
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });

  // A lead session cannot be bound as its own worker, whether lead is named or null.
  const selfWorker = runWorker(taskId, "lead");
  expect(
    lead.bindWorker(
      taskId,
      selfWorker,
      binding({ workerId: selfWorker, taskKey: taskId, repo, role: "implementer" }),
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  expect(
    lead.bindWorker(
      taskId,
      selfWorker,
      binding({ workerId: selfWorker, taskKey: taskId, repo, role: "implementer", lead: null }),
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });

  // A delegated helper cannot call bindWorker or registerJudge.
  const helper = new WorkitCore(
    store,
    context(main, { caller: caller({ actor: "worker-session" }), workerId }),
  );
  expect(helper.bindWorker(taskId, workerId, implBinding)).toMatchObject({
    ok: false,
    code: "permission_denied",
  });
  expect(
    helper.registerJudge(
      taskId,
      binding({ workerId: newId(), taskKey: taskId, repo, role: "reviewer" }),
      { kind: "host", host: "workit_cli", handle: "lead:ses-other" },
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });
});

test("registerJudge: given a lead or an assigned worker, when registered as a judge, then it is refused; a valid judge is idempotent before and after reporting and hidden in task views until it reports", () => {
  const { main } = repository();
  const { store, lead, taskId, workerId } = leadTask(main);
  const repo = repoOf(main);

  // Lead cannot judge its own work (whether via default caller session, explicit lead session, or null binding.lead matching task creator).
  const selfJudgeBinding = binding({
    workerId: newId(),
    taskKey: taskId,
    repo,
    role: "reviewer",
    lead: "lead",
  });
  expect(lead.registerJudge(taskId, selfJudgeBinding)).toMatchObject({
    ok: false,
    code: "permission_denied",
  });
  expect(
    lead.registerJudge(taskId, selfJudgeBinding, {
      kind: "host",
      host: "workit_cli",
      handle: "lead",
    }),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  expect(
    lead.registerJudge(taskId, binding({ ...selfJudgeBinding, lead: null }), {
      kind: "host",
      host: "workit_cli",
      handle: "lead",
    }),
  ).toMatchObject({ ok: false, code: "permission_denied" });

  // Non-reviewer role and collisions with an assigned worker (by id or session) are refused.
  expect(
    lead.registerJudge(
      taskId,
      binding({ workerId: newId(), taskKey: taskId, repo, role: "implementer" }),
      { kind: "host", host: "workit_cli", handle: "lead:ses-x" },
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  expect(
    lead.registerJudge(taskId, binding({ workerId, taskKey: taskId, repo, role: "reviewer" }), {
      kind: "host",
      host: "workit_cli",
      handle: "lead:ses-y",
    }),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  expect(
    lead.registerJudge(
      taskId,
      binding({ workerId: newId(), taskKey: taskId, repo, role: "reviewer" }),
      { kind: "host", host: "workit_cli", handle: "lead:worker-session" },
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });
  // Even with lead: null, registering a judge whose handle collides with an assigned worker via its persisted coordinator/lead is refused.
  expect(
    lead.registerJudge(
      taskId,
      binding({ workerId: newId(), taskKey: taskId, repo, role: "reviewer", lead: null }),
      { kind: "host", host: "workit_cli", handle: "lead:worker-session" },
    ),
  ).toMatchObject({ ok: false, code: "permission_denied" });

  // Register a real judge: stored on the task, hidden in taskView until it reports.
  const judgeId = newId();
  const judgeBinding = binding({
    workerId: judgeId,
    taskKey: taskId,
    repo,
    role: "reviewer",
    lead: "lead",
  });
  const judgeSession = {
    kind: "host" as const,
    host: "workit_cli" as const,
    handle: "lead:judge-1",
  };
  const registered = ok(lead.registerJudge(taskId, judgeBinding, judgeSession));
  expect(registered.id).toBe(judgeId);
  expect(registered.data).toMatchObject({
    state: "stopped",
    report: null,
    binding: judgeBinding,
    session: judgeSession,
  });

  // Stored record has the pending judge row, but full task view hides it while keeping the implementer row.
  expect(ok(store.readTask(taskId)).workers.map((entry) => entry.id)).toContain(judgeId);
  const viewBeforeReport = ok(
    lead.task({ schemaVersion: 1, action: "inspect", taskId, view: "full" }),
  ) as { task: { workers: Array<{ id: string }> } };
  expect(viewBeforeReport.task.workers.map((entry) => entry.id)).toContain(workerId);
  expect(viewBeforeReport.task.workers.map((entry) => entry.id)).not.toContain(judgeId);

  // Re-registering the same judge session (even with a newly minted workerId) is idempotent.
  const again = ok(
    lead.registerJudge(taskId, binding({ ...judgeBinding, workerId: newId() }), judgeSession),
  );
  expect(again.id).toBe(judgeId);
  expect(again.data.binding).toEqual(judgeBinding);

  // Once the judge reports, its binding stays and it appears in full task views.
  const judgeCore = new WorkitCore(
    store,
    context(main, { caller: caller({ actor: "lead:judge-1" }), binding: judgeBinding }),
  );
  const reported = ok(judgeCore.worker(report(judgeId)));
  expect(reported.data.binding).toEqual(judgeBinding);
  expect(reported.data.report).toMatchObject({ outcome: "completed", summary: "done" });

  const viewAfterReport = ok(
    lead.task({ schemaVersion: 1, action: "inspect", taskId, view: "full" }),
  ) as { task: { workers: Array<{ id: string }> } };
  expect(viewAfterReport.task.workers.map((entry) => entry.id)).toContain(judgeId);

  // Re-registering after reporting still returns the exact same judge row without creating a duplicate.
  const afterReport = ok(
    lead.registerJudge(taskId, binding({ ...judgeBinding, workerId: newId() }), judgeSession),
  );
  expect(afterReport.id).toBe(judgeId);
  expect(afterReport.data.binding).toEqual(judgeBinding);
  expect(afterReport.data.report).toMatchObject({ summary: "done" });
  expect(
    ok(store.readTask(taskId)).workers.filter((entry) => entry.data.assignment.role === "reviewer"),
  ).toHaveLength(1);
});

test("taskView: given a cancelled never-started assigned reviewer worker (even if bound before cancel), when taskView renders, then it stays visible and is never misclassified as a pending judge", () => {
  const { main } = repository();
  const { store, lead, taskId } = leadTask(main);
  const repo = repoOf(main);

  // Assign a reviewer worker, bind it before start, and cancel it without ever observing a host session.
  const assignedReviewerId = idOf(
    lead.worker({
      schemaVersion: 1,
      action: "assign",
      taskId,
      assignment: {
        role: "reviewer",
        objective: "review the slice",
        scope: scope({ paths: ["src"] }),
        decisionIds: [],
        requirementIds: [],
        candidateId: null,
        stoppingCondition: "report the review",
      },
    }),
  );
  ok(
    lead.bindWorker(
      taskId,
      assignedReviewerId,
      binding({ workerId: assignedReviewerId, taskKey: taskId, repo, role: "reviewer" }),
    ),
  );
  ok(
    lead.worker({
      schemaVersion: 1,
      action: "cancel",
      taskId,
      workerId: assignedReviewerId,
      reason: "no longer needed",
    }),
  );

  // The cancelled reviewer row has state=stopped, report=null, binding.role=reviewer, provenance.workerId=null, session=null: it must remain visible in taskView.
  const stored = ok(store.readTask(taskId)).workers.find(
    (entry) => entry.id === assignedReviewerId,
  );
  expect(stored?.data).toMatchObject({ state: "stopped", report: null, session: null });
  const view = ok(lead.task({ schemaVersion: 1, action: "inspect", taskId, view: "full" })) as {
    task: { workers: Array<{ id: string }> };
  };
  expect(view.task.workers.map((entry) => entry.id)).toContain(assignedReviewerId);
});

test("updateWorker: given a worker or registered judge row, when updateWorker runs, then operational fields update with no-op revision preservation while identity/binding stay immutable, helpers are refused, and judge state stays stopped", () => {
  const { main } = repository();
  const { store, lead, taskId, workerId } = leadTask(main);
  const repo = repoOf(main);
  const implBinding = binding({ workerId, taskKey: taskId, repo, role: "implementer" });
  const before = ok(lead.bindWorker(taskId, workerId, implBinding));

  // Operational update changes state, report, scopeDescription, and recordedAt while preserving identity/provenance/role/scope paths/session/coordinator/binding.
  const updated = ok(
    lead.updateWorker(taskId, workerId, {
      state: "stopped",
      report: { outcome: "completed", summary: "host captured", evidenceIds: [], findingIds: [] },
      scopeDescription: "WORKTREE: /tmp/wt-1",
      recordedAt: "2026-01-01T00:05:00Z",
    }),
  );
  expect(updated.recordedAt).toBe("2026-01-01T00:05:00Z");
  expect(updated.id).toBe(before.id);
  expect(updated.provenance).toEqual(before.provenance);
  expect(updated.data).toMatchObject({
    state: "stopped",
    report: { outcome: "completed", summary: "host captured" },
    session: before.data.session,
    coordinator: before.data.coordinator,
    binding: implBinding,
    assignment: {
      role: "implementer",
      scope: {
        description: "WORKTREE: /tmp/wt-1",
        paths: before.data.assignment.scope.paths,
        exclusions: before.data.assignment.scope.exclusions,
      },
    },
  });

  // No-op patch (returning null or identical values) does not bump the task revision.
  const revAfterUpdate = ok(store.readTask(taskId)).revision;
  expect(lead.updateWorker(taskId, workerId, () => null)).toMatchObject({
    ok: true,
    revision: revAfterUpdate,
  });
  expect(
    lead.updateWorker(taskId, workerId, {
      state: "stopped",
      scopeDescription: "WORKTREE: /tmp/wt-1",
    }),
  ).toMatchObject({ ok: true, revision: revAfterUpdate });

  // Delegated helper callers are refused.
  const helper = new WorkitCore(
    store,
    context(main, { caller: caller({ actor: "worker-session" }), workerId }),
  );
  expect(helper.updateWorker(taskId, workerId, { state: "running" })).toMatchObject({
    ok: false,
    code: "permission_denied",
  });

  // A registered judge row cannot have its state changed away from "stopped".
  const judgeId = newId();
  ok(
    lead.registerJudge(
      taskId,
      binding({ workerId: judgeId, taskKey: taskId, repo, role: "reviewer" }),
      { kind: "host", host: "workit_cli", handle: "lead:judge-2" },
    ),
  );
  expect(lead.updateWorker(taskId, judgeId, { state: "running" })).toMatchObject({
    ok: false,
    code: "permission_denied",
  });
  expect(ok(store.readTask(taskId)).workers.find((entry) => entry.id === judgeId)?.data.state).toBe(
    "stopped",
  );
});
