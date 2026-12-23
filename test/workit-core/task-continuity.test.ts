import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TaskStore,
  WorkitCore,
  sha256,
  type OperationContext,
  type TaskView,
} from "@/packages/workit-core/src/core";
import { compactTaskContext } from "@/packages/workit-core/src/core/task-context";
import { exportTask } from "@/packages/workit-core/src/core/task-export";
import { caller, scope, taskStartRequest } from "./task-fixtures";
import { workspaceFileOf } from "./store-files";

const root = () => mkdtempSync(join(tmpdir(), "workit-continuity-"));
const context = (checkout: string): OperationContext => ({
  root: checkout,
  caller: caller(),
  capabilities: [],
  constraints: [],
  now: "2026-01-01T00:00:00Z",
});

const started = () => {
  const checkout = root();
  const store = new TaskStore(checkout);
  const core = new WorkitCore(store, context(checkout));
  const result = core.task(taskStartRequest());
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  const task = store.readTask((result.data as { id: string }).id);
  const workspace = store.readWorkspace();
  if (!task.ok || !workspace.ok || !workspace.data) throw new Error("task setup failed");
  return { checkout, store, core, task: task.data, workspace: workspace.data };
};

test("export digest excludes its own digest and never exports live workspace ownership", () => {
  const source = started();
  const writer = {
    state: "held" as const,
    owner: {
      taskId: source.task.id,
      workerId: null,
      session: {
        kind: "host" as const,
        host: "workit_cli" as const,
        handle: "credential",
      },
    },
    acquiredAt: "2026-01-01T00:00:00Z",
  };
  writeFileSync(
    workspaceFileOf(source.checkout),
    `${JSON.stringify({ ...source.workspace, writer })}\n`,
  );
  const exported = exportTask(source.store, source.task.id, "2026-01-01T00:00:00Z");
  expect(exported.ok).toBe(true);
  if (!exported.ok) throw new Error(exported.error);
  const bundle = exported.data as any;
  expect(bundle).not.toHaveProperty("workspace");
  expect(JSON.stringify(bundle)).not.toContain("credential");
  expect(bundle.digest).toBe(
    sha256({
      schemaVersion: bundle.schemaVersion,
      exportedAt: bundle.exportedAt,
      sourceWorkspaceId: bundle.sourceWorkspaceId,
      task: bundle.task,
    }),
  );
  expect(bundle.digest).not.toBe(sha256({ ...bundle, digest: bundle.digest }));
});

test("compact context contains decisions, gaps, and next action once without transcript history", () => {
  const value = started();
  const decisionText = "choose the small fix";
  const view = {
    task: {
      ...value.task,
      progress: { summary: "summary", nextAction: "run checks", blockers: [] },
      decisions: [
        {
          id: randomUUID(),
          recordedAt: "2026-01-01T00:00:00Z",
          provenance: value.task.intent.provenance,
          data: {
            purpose: "design" as const,
            binding: {
              taskId: value.task.id,
              workspaceId: value.workspace.id,
              scope: scope(),
              presented: decisionText,
              contentRefs: [],
            },
            digest: "a".repeat(64),
            response: "approved" as const,
            requirementIds: [],
            revoked: null,
          },
        },
      ],
    },
    workspace: value.workspace,
    capabilities: [],
    requirements: [
      {
        requirementId: "b".repeat(64),
        status: "unsatisfied",
        evidenceIds: [],
        decisionIds: [],
        reason: "missing check",
      },
    ],
    evidence: [],
  } as unknown as TaskView;
  const compact = compactTaskContext(view);
  const parsed = JSON.parse(compact) as Record<string, unknown>;
  expect(parsed).toMatchObject({
    nextAction: "run checks",
    gaps: ["missing check"],
  });
  expect(parsed.decisions).toEqual([
    {
      id: expect.any(String),
      purpose: "design",
      status: "approved",
      digest: "a".repeat(64),
      choice: decisionText,
      references: [],
    },
  ]);
  expect(compact).not.toContain("transcript");
  expect(compact).toContain(decisionText);
  expect(compact.match(/run checks/g)?.length).toBe(1);
});
