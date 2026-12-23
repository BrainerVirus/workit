import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TaskStore,
  WorkitCore,
  success,
  type NativeWorkerVerifier,
  type OperationContext,
} from "@/packages/workit-core/src/core";
import { caller, checkObservation, scope, taskStartRequest } from "./task-fixtures";

// #317 (absorbs #319), #647 and retro 2026-11-10 B5: a finding round-trips in
// one turn, and every refusal on the way names its fix.

const now = "2026-01-01T00:00:00Z";
const srcRef = { kind: "file", path: "src/retry.ts", digest: null } as const;

const context = (root: string, options: Partial<OperationContext> = {}): OperationContext => ({
  root,
  caller: caller(),
  capabilities: [],
  constraints: [],
  now,
  ...options,
});

const verifier = (): NativeWorkerVerifier => ({
  verifyWorker: ({ expected, caller: actual }) =>
    success(null, null, {
      kind: "host_observed",
      host: actual.host,
      session: expected.session,
      workerId: expected.workerId,
    }),
});

/** A task whose lead started it, with paths `leadPaths`. */
const started = (leadPaths = ["."], host: "workit_cli" | "pi" = "workit_cli") => {
  const root = mkdtempSync(join(tmpdir(), "workit-finding-roundtrip-"));
  const store = new TaskStore(root);
  const lead = new WorkitCore(
    store,
    context(root, { caller: caller({ host }), nativeWorker: verifier() }),
  );
  const result = lead.task(
    taskStartRequest({
      intent: { objective: "x", scope: scope({ paths: leadPaths }), authorityRefs: [] },
    }),
  );
  if (!result.ok) throw new Error(result.error);
  const taskId = (result.data as { id: string }).id;
  return { root, store, lead, taskId };
};

/** A running reviewer helper on `src`, as OpenCode and Pi launch one. */
const runningReviewer = (world: ReturnType<typeof started>) => {
  const { store, lead, taskId, root } = world;
  const workspace = store.readWorkspace();
  if (!workspace.ok || !workspace.data) throw new Error("workspace missing");
  const assigned = lead.worker({
    schemaVersion: 1,
    action: "assign",
    taskId,
    expectedWorkspaceRevision: workspace.data.revision,
    assignment: {
      role: "reviewer",
      objective: "review src",
      scope: scope({ paths: ["src"] }),
      decisionIds: [],
      requirementIds: [],
      candidateId: null,
      stoppingCondition: "report",
    },
  });
  if (!assigned.ok) throw new Error(assigned.error);
  const task = store.readTask(taskId);
  const after = store.readWorkspace();
  if (!task.ok || !after.ok || !after.data) throw new Error("state missing");
  const running = lead.observeWorkerLifecycle({
    taskId,
    workerId: assigned.data.id,
    expectedRevision: task.data.revision,
    expectedWorkspaceRevision: after.data.revision,
    state: "running",
    session: { kind: "host", host: "workit_cli", handle: "reviewer-session" },
    observation: { event: "worker-started" },
  });
  if (!running.ok) throw new Error(running.error);
  return new WorkitCore(
    store,
    context(root, { caller: caller({ actor: "reviewer-session" }), workerId: assigned.data.id }),
  );
};

const recordFinding = (core: WorkitCore, taskId: string) => {
  const recorded = core.finding({
    schemaVersion: 1,
    action: "record",
    taskId,
    claim: "retry loop swallows the timeout",
    consequence: "a hung call reads as success",
    scope: scope({ paths: ["src"] }),
    candidateId: null,
    refs: [srcRef],
  });
  if (!recorded.ok) throw new Error(recorded.error);
  return recorded.data.id;
};

/** A check the CLI observed on the current tree. */
const passCheck = (world: ReturnType<typeof started>) => {
  const recorded = new WorkitCore(world.store, context(world.root)).observeCheck({
    taskId: world.taskId,
    observation: checkObservation(),
  });
  if (!recorded.ok) throw new Error(recorded.error);
  return recorded.data.id;
};

const resolve = (core: WorkitCore, taskId: string, findingId: string, disposition = "fixed") =>
  core.finding({
    schemaVersion: 1,
    action: "resolve",
    taskId,
    findingId,
    disposition,
    reason: "the loop rethrows now",
  });

test("Given a helper's finding, When a check passed after it, Then the helper resolves it as fixed and the resolution names the check; without one it is refused", () => {
  const world = started();
  const reviewer = runningReviewer(world);
  passCheck(world);
  const later = new WorkitCore(world.store, context(world.root, { now: "2026-01-01T00:00:01Z" }));
  const findingId = recordFinding(later, world.taskId);
  expect(resolve(world.lead, world.taskId, findingId)).toMatchObject({
    ok: false,
    code: "permission_denied",
    error: expect.stringContaining("run `workit check <name>`"),
  });
  const own = recordFinding(reviewer, world.taskId);
  const checkId = passCheck(world);
  expect(resolve(reviewer, world.taskId, own)).toMatchObject({
    ok: true,
    data: { data: { disposition: "fixed", resolution: { evidenceIds: [checkId] } } },
  });
});

test("Given a helper, When it resolves a finding it did not record, or defers or reopens its own, Then it is refused; its own it may dismiss with a reason", () => {
  const world = started();
  const reviewer = runningReviewer(world);
  const leadFinding = recordFinding(world.lead, world.taskId);
  for (const disposition of ["fixed", "dismissed"])
    expect(resolve(reviewer, world.taskId, leadFinding, disposition)).toMatchObject({
      ok: false,
      code: "permission_denied",
      error: "helpers resolve only the findings they recorded; the lead resolves this one",
    });
  const own = recordFinding(reviewer, world.taskId);
  for (const disposition of ["open", "deferred"])
    expect(resolve(reviewer, world.taskId, own, disposition)).toMatchObject({
      ok: false,
      code: "permission_denied",
    });
  expect(resolve(reviewer, world.taskId, own, "dismissed")).toMatchObject({ ok: true });
});

test("Given a deferral, When it names a decision, Then the decision is kept; an unknown one is refused", () => {
  const world = started();
  const findingId = recordFinding(world.lead, world.taskId);
  const decision = world.lead.decision({
    action: "record",
    taskId: world.taskId,
    purpose: "limitation",
    response: "approved",
    presented: "Ship with it?",
  });
  if (!decision.ok) throw new Error(decision.error);
  const defer = (decisionIds: string[]) =>
    world.lead.finding({
      action: "resolve",
      taskId: world.taskId,
      findingId,
      disposition: "deferred",
      reason: "next release",
      decisionIds,
    });
  expect(defer(["deadbeef"])).toMatchObject({ ok: false, code: "invalid_input" });
  expect(defer([decision.data.id])).toMatchObject({
    ok: true,
    data: { data: { resolution: { decisionIds: [decision.data.id] } } },
  });
});

test.each([
  ["resolve", { id: "0123456789ab", resolution: "fixed" }, "findingId"],
  ["record", { severity: "high", title: "t", file: "src/a.ts", branch: "b" }, "claim"],
])(
  "Given a finding %s payload with wrong keys, When refused, Then the error prints one valid example payload for that action",
  (action, keys, needed) => {
    const world = started();
    const refused = world.lead.finding({ schemaVersion: 1, action, taskId: world.taskId, ...keys });
    expect(refused).toMatchObject({ ok: false, code: "invalid_input" });
    if (refused.ok) throw new Error("expected a refusal");
    const example = refused.error.match(/Example: (\{.*\})$/u)?.[1];
    expect(example).toBeDefined();
    const payload = JSON.parse(example!) as Record<string, unknown>;
    expect(payload).toMatchObject({ action });
    expect(payload).toHaveProperty(needed);
    if (action === "resolve") expect(payload).toMatchObject({ disposition: "fixed" });
    for (const key of Object.keys(keys)) expect(refused.error).toContain(key);
  },
);

test("Given lead paths [apps/**] and a worker scope [apps/web/**, lib/x/**], When assign is refused, Then the reason names lib/x/** and the lead globs, not the whole arrays", () => {
  const world = started(["apps/**"]);
  const workspace = world.store.readWorkspace();
  if (!workspace.ok || !workspace.data) throw new Error("workspace missing");
  const refused = world.lead.worker({
    schemaVersion: 1,
    action: "assign",
    taskId: world.taskId,
    expectedWorkspaceRevision: workspace.data.revision,
    assignment: {
      role: "implementer",
      objective: "build",
      scope: scope({ paths: ["apps/web/**", "lib/x/**"] }),
      decisionIds: [],
      requirementIds: [],
      candidateId: null,
      stoppingCondition: "report",
    },
  });
  expect(refused).toMatchObject({
    ok: false,
    code: "permission_denied",
    error: "worker assignment is outside task scope: lib/x/** is not inside lead paths apps/**",
  });
  if (refused.ok) throw new Error("expected a refusal");
  expect(JSON.stringify(refused)).not.toContain("apps/web/**");
});

test("Given a helper's finding the lead reopened or dismissed, When the helper resolves it again, Then it is refused because the lead now owns it", () => {
  const world = started();
  const reviewer = runningReviewer(world);
  const reopened = recordFinding(reviewer, world.taskId);
  passCheck(world);
  expect(resolve(reviewer, world.taskId, reopened)).toMatchObject({ ok: true });
  // A helper resolves only while its finding is open.
  expect(resolve(reviewer, world.taskId, reopened, "dismissed")).toMatchObject({
    ok: false,
    code: "permission_denied",
  });
  expect(resolve(world.lead, world.taskId, reopened, "open")).toMatchObject({ ok: true });
  const again = resolve(reviewer, world.taskId, reopened);
  expect(again).toMatchObject({ ok: false, code: "permission_denied" });
  if (again.ok) throw new Error("expected a refusal");
  expect(again.error).toContain("the lead now owns this finding");

  const dismissed = recordFinding(reviewer, world.taskId);
  expect(resolve(world.lead, world.taskId, dismissed, "dismissed")).toMatchObject({
    ok: true,
  });
  const late = resolve(reviewer, world.taskId, dismissed);
  expect(late).toMatchObject({ ok: false, code: "permission_denied" });
  if (late.ok) throw new Error("expected a refusal");
  expect(late.error).toContain("the lead now owns this finding");
});

test("Given a finding id no finding has, When resolved, Then the error lists the task's open findings", () => {
  const world = started();
  const findingId = recordFinding(world.lead, world.taskId);
  const refused = resolve(world.lead, world.taskId, "deadbeef");
  if (refused.ok) throw new Error("expected a refusal");
  expect(refused.code).toBe("not_found");
  expect(refused.error).toContain(`its open findings: ${findingId}`);
});
