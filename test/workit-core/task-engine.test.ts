import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TaskStore,
  WorkitCore,
  captureCandidate,
  evaluateEvidence,
  success,
  type OperationContext,
} from "@/packages/workit-core/src/core";
import { storeDirOf, workspaceFileOf } from "./store-files";
import { caller, ref, scope, taskStartRequest } from "./task-fixtures";

const context = (root: string): OperationContext => ({
  root,
  caller: caller(),
  capabilities: [],
  constraints: [],
  now: "2026-01-01T00:00:00Z",
});

test("a task starts active and inspection is read-only", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-engine-"));
  const store = new TaskStore(root);
  const core = new WorkitCore(store, context(root));
  const started = core.task(
    taskStartRequest({
      intent: { objective: "x", scope: scope(), authorityRefs: [ref()] },
    }),
  );
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.error);
  const taskId = (started.data as any).id as string;
  const before = store.readTask(taskId);
  const inspected = core.task({
    schemaVersion: 1,
    action: "inspect",
    taskId,
    view: "full",
  });
  expect(inspected.ok).toBe(true);
  expect(store.readTask(taskId)).toEqual(before);
});

test("task history search matches summaries and decisions, orders and limits read-only results", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-history-"));
  const store = new TaskStore(root);
  const makeCore = (now: string) => new WorkitCore(store, { ...context(root), now });
  const start = (now: string, objective: string) => {
    const workspace = store.readWorkspace();
    return makeCore(now).task(
      taskStartRequest({
        expectedWorkspaceRevision: workspace.ok ? (workspace.data?.revision ?? null) : null,
        intent: { objective, scope: scope(), authorityRefs: [ref()] },
      }),
    );
  };
  const older = start("2026-01-01T00:00:00Z", "History search older summary");
  const newer = start("2026-01-02T00:00:00Z", "History search decision topic");
  expect(older.ok && newer.ok).toBe(true);
  if (!older.ok || !newer.ok) throw new Error("tasks missing");
  const newerId = (newer.data as { id: string }).id;
  const saved = store.readTask(newerId);
  if (!saved.ok) throw new Error("task missing");
  const decision = {
    purpose: "design" as const,
    binding: {
      taskId: newerId,
      workspaceId: saved.data.workspaceId,
      scope: scope(),
      presented: "Retain the violet history marker",
      contentRefs: [],
    },
    digest: "a".repeat(64),
    response: "stated" as const,
    requirementIds: [],
    revoked: null,
  };
  const amended = store.mutateTask(newerId, saved.data.revision, (task) =>
    success(task.revision, null, {
      ...task,
      decisions: [
        ...task.decisions,
        {
          id: "00000000-0000-4000-8000-000000000001",
          recordedAt: "2026-01-02T00:00:00Z",
          provenance: {
            kind: "host_observed",
            host: "workit_cli",
            session: null,
            workerId: null,
          },
          data: decision,
        },
      ],
    }),
  );
  expect(amended.ok).toBe(true);

  // Searching is read-only: no task log or workspace record changes.
  const taskDir = join(storeDirOf(root), "tasks");
  const logs = () =>
    readdirSync(taskDir)
      .toSorted()
      .map((name) => [name, readFileSync(join(taskDir, name, "events.jsonl"), "utf8")]);
  const before = logs();
  const workspaceBefore = readFileSync(workspaceFileOf(root), "utf8");
  const hit = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: "violet history",
    limit: 1,
  });
  expect(hit.ok).toBe(true);
  if (!hit.ok) throw new Error("search failed");
  expect((hit.data as { id: string }[]).map(({ id }) => id)).toEqual([newerId]);
  expect(hit.data).toMatchObject([{ source: { host: "workit_cli", kind: "host_observed" } }]);
  const summaryHit = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: "older summary",
  });
  expect(summaryHit.ok && (summaryHit.data as { id: string }[]).length).toBe(1);
  const miss = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: "no such history",
  });
  expect(miss).toMatchObject({ ok: true, data: [] });
  const taskHit = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: newerId,
  });
  expect(taskHit.ok && (taskHit.data as { id: string }[]).map(({ id }) => id)).toEqual([newerId]);
  const timeHit = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: "2026-01-02",
  });
  expect(timeHit.ok && (timeHit.data as { id: string }[]).map(({ id }) => id)).toEqual([newerId]);
  const sourceHit = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: "workit_cli",
  });
  expect(sourceHit.ok && (sourceHit.data as { id: string }[]).length).toBe(2);
  const project = store.readWorkspace();
  if (!project.ok || !project.data) throw new Error("workspace missing");
  const projectHit = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: project.data.id,
  });
  expect(projectHit.ok && (projectHit.data as { id: string }[]).length).toBe(2);
  const ordered = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: "history",
    limit: 1,
  });
  expect(ordered.ok && (ordered.data as { id: string }[]).map(({ id }) => id)).toEqual([newerId]);
  const orderedAll = makeCore("2026-01-03T00:00:00Z").task({
    schemaVersion: 1,
    action: "list",
    status: "all",
    query: "history",
    limit: 2,
  });
  expect(orderedAll.ok && (orderedAll.data as { id: string }[]).map(({ id }) => id)).toEqual([
    newerId,
    (older.data as { id: string }).id,
  ]);
  expect(logs()).toEqual(before);
  expect(readFileSync(workspaceFileOf(root), "utf8")).toBe(workspaceBefore);
});

test("lifecycle pauses, resumes, and stops without reopening", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-engine-"));
  const store = new TaskStore(root);
  const core = new WorkitCore(store, context(root));
  const started = core.task(taskStartRequest());
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.error);
  const task = store.listTasks();
  if (!task.ok || !task.data[0]) throw new Error("task missing");
  const workspace = store.readWorkspace();
  if (!workspace.ok || !workspace.data) throw new Error("workspace missing");
  const paused = core.task({
    schemaVersion: 1,
    action: "pause",
    taskId: task.data[0].id,
    expectedRevision: task.data[0].revision,
    expectedWorkspaceRevision: workspace.data.revision,
    reason: "wait",
  });
  expect(paused.ok).toBe(true);
  const pausedTask = store.readTask(task.data[0].id);
  const pausedWorkspace = store.readWorkspace();
  if (!pausedTask.ok || !pausedWorkspace.ok || !pausedWorkspace.data)
    throw new Error("paused state missing");
  const resumed = core.task({
    schemaVersion: 1,
    action: "resume",
    taskId: task.data[0].id,
    expectedRevision: pausedTask.data.revision,
    expectedWorkspaceRevision: pausedWorkspace.data.revision,
  });
  expect(resumed.ok).toBe(true);
  const activeTask = store.readTask(task.data[0].id);
  const activeWorkspace = store.readWorkspace();
  if (!activeTask.ok || !activeWorkspace.ok || !activeWorkspace.data)
    throw new Error("active state missing");
  const stopped = core.task({
    schemaVersion: 1,
    action: "close",
    taskId: activeTask.data.id,
    expectedRevision: activeTask.data.revision,
    expectedWorkspaceRevision: activeWorkspace.data.revision,
    outcome: "stopped",
    summary: "stopped",
    decisionIds: [],
  });
  expect(stopped).toMatchObject({
    ok: true,
    data: { status: "closed", closure: { outcome: "stopped" } },
  });
  const closed = store.readTask(task.data[0].id);
  if (!closed.ok) throw new Error(closed.error);
  expect(
    core.task({
      schemaVersion: 1,
      action: "resume",
      taskId: closed.data.id,
      expectedRevision: closed.data.revision,
      expectedWorkspaceRevision: activeWorkspace.data.revision,
    }),
  ).toMatchObject({ ok: false, code: "invalid_transition" });
});

test("candidate capture preserves executable and symlink metadata without following links", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-candidate-"));
  writeFileSync(join(root, "run.sh"), "echo hi");
  chmodSync(join(root, "run.sh"), 0o755);
  symlinkSync("../outside", join(root, "escape"));
  const result = captureCandidate(root, scope(), []);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  expect(result.data.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: "run.sh",
        kind: "file",
        // Windows has no executable bit; chmod leaves captured mode false there.
        executable: process.platform !== "win32",
      }),
      expect.objectContaining({
        path: "escape",
        kind: "symlink",
        executable: null,
      }),
    ]),
  );
});

test("Git candidate capture ignores excluded trees while retaining tracked and relevant files", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-candidate-git-ignore-"));
  mkdirSync(join(root, "node_modules", "large"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "node_modules/\ncoverage/\n");
  writeFileSync(join(root, "node_modules", "large", "ignored.js"), "ignored");
  writeFileSync(join(root, "src", "app.ts"), "source");
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
  expect(spawnSync("git", ["add", "."], { cwd: root }).status).toBe(0);
  expect(
    spawnSync(
      "git",
      [
        "-c",
        "user.name=Workit Test",
        "-c",
        "user.email=workit@example.test",
        "commit",
        "-qm",
        "init",
      ],
      { cwd: root },
    ).status,
  ).toBe(0);
  const candidate = captureCandidate(root, scope(), []);
  expect(candidate.ok).toBe(true);
  if (!candidate.ok) throw new Error(candidate.error);
  expect(candidate.data.files.map((file) => file.path)).toContain("src/app.ts");
  expect(candidate.data.files.map((file) => file.path)).not.toContain(
    "node_modules/large/ignored.js",
  );
  expect(candidate.data.completeness).toBe("known");
  const subdirectory = captureCandidate(root, scope({ paths: ["src"] }), []);
  expect(subdirectory).toMatchObject({
    ok: true,
    data: { files: [{ path: "src/app.ts" }] },
  });
});

test("Git candidate capture includes untracked non-ignored source files", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-candidate-git-untracked-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "dist/\n");
  writeFileSync(join(root, "src", "tracked.ts"), "tracked");
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
  expect(spawnSync("git", ["add", "."], { cwd: root }).status).toBe(0);
  expect(
    spawnSync(
      "git",
      [
        "-c",
        "user.name=Workit Test",
        "-c",
        "user.email=workit@example.test",
        "commit",
        "-qm",
        "init",
      ],
      { cwd: root },
    ).status,
  ).toBe(0);
  writeFileSync(join(root, "src", "new.ts"), "untracked");
  const candidate = captureCandidate(root, scope(), []);
  expect(candidate.ok).toBe(true);
  if (!candidate.ok) throw new Error(candidate.error);
  expect(candidate.data.files.map((file) => file.path)).toContain("src/new.ts");
  expect(candidate.data.completeness).toBe("known");
});

test("Git candidate capture keeps force-tracked files under ignore rules", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-candidate-git-forced-"));
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  writeFileSync(join(root, "node_modules", "pkg", "forced.js"), "forced");
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
  expect(spawnSync("git", ["add", "-f", "node_modules/pkg/forced.js"], { cwd: root }).status).toBe(
    0,
  );
  expect(
    spawnSync(
      "git",
      [
        "-c",
        "user.name=Workit Test",
        "-c",
        "user.email=workit@example.test",
        "commit",
        "-qm",
        "init",
      ],
      { cwd: root },
    ).status,
  ).toBe(0);
  writeFileSync(join(root, "node_modules", "pkg", "ignored.js"), "ignored");
  const candidate = captureCandidate(root, scope(), []);
  expect(candidate.ok).toBe(true);
  if (!candidate.ok) throw new Error(candidate.error);
  expect(candidate.data.files.map((file) => file.path)).toContain("node_modules/pkg/forced.js");
  expect(candidate.data.files.map((file) => file.path)).not.toContain(
    "node_modules/pkg/ignored.js",
  );
  expect(candidate.data.completeness).toBe("known");
});

test("non-Git candidate capture recursively walks nested files", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-candidate-nongit-walk-"));
  mkdirSync(join(root, "nested", "deep"), { recursive: true });
  writeFileSync(join(root, "nested", "deep", "leaf.txt"), "leaf");
  const candidate = captureCandidate(root, scope(), []);
  expect(candidate.ok).toBe(true);
  if (!candidate.ok) throw new Error(candidate.error);
  expect(candidate.data.files.map((file) => file.path)).toContain("nested/deep/leaf.txt");
  expect(candidate.data.completeness).toBe("known");
});

test("candidate capture is deterministic, records absent scope paths, and rejects duplicate environments", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-candidate-"));
  const captured = captureCandidate(root, scope({ paths: ["missing", "."] }), [
    { name: "Z_INPUT", value: null },
    { name: "A_INPUT", value: "one" },
  ]);
  expect(captured.ok).toBe(true);
  if (!captured.ok) throw new Error(captured.error);
  expect(captured.data.files).toEqual(
    expect.arrayContaining([{ path: "missing", kind: "absent", digest: null, executable: null }]),
  );
  expect(captured.data.environment.map((item) => item.name)).toEqual(["A_INPUT", "Z_INPUT"]);
  expect(
    captureCandidate(root, scope(), [
      { name: "A_INPUT", value: "one" },
      { name: "A_INPUT", value: "two" },
    ]),
  ).toMatchObject({ ok: false, code: "invalid_input" });
});

test("canonical relative scope spellings still inventory and stale edits", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-scope-canonical-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "before");
  const before = captureCandidate(root, scope({ paths: ["./src/"] }), []);
  expect(before.ok).toBe(true);
  if (!before.ok) throw new Error(before.error);
  expect(before.data.files).toEqual(
    expect.arrayContaining([expect.objectContaining({ path: "src/a.ts", kind: "file" })]),
  );
  writeFileSync(join(root, "src", "a.ts"), "after");
  const after = captureCandidate(root, scope({ paths: ["src"] }), []);
  expect(after.ok).toBe(true);
  if (!after.ok) throw new Error(after.error);
  expect(after.data.id).not.toBe(before.data.id);
});

test("candidate inventory retains staged deletions as absent entries", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-staged-delete-"));
  writeFileSync(join(root, "removed.txt"), "tracked");
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
  expect(spawnSync("git", ["add", "removed.txt"], { cwd: root }).status).toBe(0);
  expect(
    spawnSync(
      "git",
      [
        "-c",
        "user.name=Workit Test",
        "-c",
        "user.email=workit@example.test",
        "commit",
        "-qm",
        "init",
      ],
      { cwd: root },
    ).status,
  ).toBe(0);
  unlinkSync(join(root, "removed.txt"));
  expect(spawnSync("git", ["add", "-u"], { cwd: root }).status).toBe(0);
  const candidate = captureCandidate(root, scope(), []);
  expect(candidate.ok).toBe(true);
  if (!candidate.ok) throw new Error(candidate.error);
  expect(candidate.data.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: "removed.txt",
        kind: "absent",
        digest: null,
      }),
    ]),
  );
});

test("relevant environment changes stale evidence regardless of file scope", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-environment-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "a");
  const before = captureCandidate(root, scope({ paths: ["src"] }), [
    { name: "RUNTIME", value: "one" },
  ]);
  const after = captureCandidate(root, scope({ paths: ["src"] }), [
    { name: "RUNTIME", value: "two" },
  ]);
  expect(before.ok).toBe(true);
  expect(after.ok).toBe(true);
  if (!before.ok || !after.ok) throw new Error("environment candidate missing");
  const requirementId = "4".repeat(64);
  const task = {
    candidates: [before.data],
    policy: {
      requirements: [{ id: requirementId, scope: scope({ paths: ["src"] }) }],
    },
    evidence: [
      {
        id: "5".repeat(16),
        data: {
          kind: "check",
          result: "passed",
          requirementIds: [requirementId],
          beforeCandidateId: before.data.id,
          candidateId: before.data.id,
        },
      },
    ],
  } as any;
  expect(evaluateEvidence(task, after.data)[0]).toMatchObject({
    status: "stale",
  });
  const unknown = captureCandidate(root, scope({ paths: ["src"] }), [
    { name: "RUNTIME", value: null },
  ]);
  expect(unknown).toMatchObject({
    ok: true,
    data: { completeness: "uncertain" },
  });
  if (!unknown.ok) throw new Error(unknown.error);
  const uncertainTask = {
    ...task,
    candidates: [unknown.data],
    evidence: [
      {
        ...task.evidence[0],
        data: {
          ...task.evidence[0].data,
          beforeCandidateId: unknown.data.id,
          candidateId: unknown.data.id,
        },
      },
    ],
  };
  expect(evaluateEvidence(uncertainTask, after.data)[0]).toMatchObject({
    status: "stale",
  });
});

test("engine mutations honor a fixed trusted clock", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-clock-"));
  const store = new TaskStore(root);
  const core = new WorkitCore(store, context(root));
  const started = core.task(taskStartRequest());
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.error);
  const taskId = (started.data as any).id as string;
  const task = store.readTask(taskId);
  expect(task.ok).toBe(true);
  if (!task.ok) throw new Error(task.error);
  expect(task.data.createdAt).toBe("2026-01-01T00:00:00Z");
  const assessed = core.finding({
    action: "record",
    taskId: taskId,
    claim: "a claim",
    consequence: "a consequence",
  });
  if (!assessed.ok) throw new Error(assessed.error);
  const assessedTask = store.readTask(taskId);
  expect(assessedTask.ok).toBe(true);
  if (!assessedTask.ok) throw new Error(assessedTask.error);
  expect(assessedTask.data.findings.at(-1)?.recordedAt).toBe("2026-01-01T00:00:00Z");
});

test("trusted clocks are isolated between cores sharing one store", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-clock-isolation-"));
  const store = new TaskStore(root);
  const first = new WorkitCore(store, context(root));
  const second = new WorkitCore(store, {
    ...context(root),
    now: "2030-02-03T04:05:06Z",
    caller: caller({ actor: "second" }),
  });
  const started = first.task(taskStartRequest());
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.error);
  const firstTask = store.readTask((started.data as any).id as string);
  expect(firstTask.ok).toBe(true);
  if (!firstTask.ok) throw new Error(firstTask.error);
  const workspace = store.readWorkspace();
  expect(workspace.ok).toBe(true);
  if (!workspace.ok || !workspace.data) throw new Error("workspace missing");
  const secondStarted = second.task(
    taskStartRequest({ expectedWorkspaceRevision: workspace.data.revision }),
  );
  expect(secondStarted.ok).toBe(true);
  if (!secondStarted.ok) throw new Error(secondStarted.error);
  const assessed = first.finding({
    action: "record",
    taskId: firstTask.data.id,
    claim: "a claim",
    consequence: "a consequence",
  });
  if (!assessed.ok) throw new Error(assessed.error);
  const after = store.readTask(firstTask.data.id);
  expect(after.ok).toBe(true);
  if (!after.ok) throw new Error(after.error);
  expect(after.data.findings.at(-1)?.recordedAt).toBe("2026-01-01T00:00:00Z");
});

test("a context rooted at another checkout cannot read or mutate the store", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-root-"));
  const other = mkdtempSync(join(tmpdir(), "workit-other-"));
  const store = new TaskStore(root);
  const core = new WorkitCore(store, { ...context(other), root: other });
  expect(core.task(taskStartRequest())).toMatchObject({
    ok: false,
    code: "invalid_input",
  });
  expect(store.readWorkspace()).toEqual(success(null, null, null));
});

test("a task closes as verified while no finding is open", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-engine-"));
  const store = new TaskStore(root);
  const core = new WorkitCore(store, context(root));
  const started = core.task(taskStartRequest());
  if (!started.ok) throw new Error(started.error);
  const task = store.listTasks();
  const workspace = store.readWorkspace();
  if (!task.ok || !task.data[0] || !workspace.ok || !workspace.data)
    throw new Error("task or workspace missing");
  expect(
    core.task({
      schemaVersion: 1,
      action: "close",
      taskId: task.data[0].id,
      expectedRevision: task.data[0].revision,
      expectedWorkspaceRevision: workspace.data.revision,
      outcome: "verified",
      summary: "done",
      decisionIds: [],
    }),
  ).toMatchObject({ ok: true, data: { status: "closed", closure: { outcome: "verified" } } });
});

test("verified closure remains blocked while a finding is open", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-engine-finding-close-"));
  const store = new TaskStore(root);
  const core = new WorkitCore(store, context(root));
  const started = core.task(taskStartRequest());
  if (!started.ok) throw new Error(started.error);
  const taskId = (started.data as any).id as string;
  const task = store.readTask(taskId);
  if (!task.ok) throw new Error(task.error);
  const afterPolicy = store.readTask(taskId);
  const workspace = store.readWorkspace();
  if (!afterPolicy.ok || !workspace.ok || !workspace.data) throw new Error("state missing");
  const finding = core.finding({
    schemaVersion: 1,
    action: "record",
    taskId,
    expectedRevision: afterPolicy.data.revision,
    claim: "open blocker",
    consequence: "unsafe closure",
    scope: afterPolicy.data.intent.data.scope,
    candidateId: null,
    refs: [ref()],
  });
  expect(finding.ok).toBe(true);
  const current = store.readTask(taskId);
  const currentWorkspace = store.readWorkspace();
  if (!current.ok || !currentWorkspace.ok || !currentWorkspace.data)
    throw new Error("state missing");
  expect(
    core.task({
      schemaVersion: 1,
      action: "close",
      taskId,
      expectedRevision: current.data.revision,
      expectedWorkspaceRevision: currentWorkspace.data.revision,
      outcome: "verified",
      summary: "done",
      decisionIds: [],
    }),
  ).toMatchObject({
    ok: false,
    code: "requirements_unsatisfied",
    error: "open findings must be resolved before closure",
  });
});
