import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod";
import {
  TaskStore,
  WorkitCore,
  success,
  type OperationContext,
  type Ref,
} from "@/packages/workit-core/src/core";
import { refSchema, rewriteRecordRefs } from "@/packages/workit-core/src/core/task-contract";
import { caller, taskStartRequest } from "./task-fixtures";

const now = "2026-01-01T00:00:00Z";

const context = (root: string, options: Partial<OperationContext> = {}): OperationContext => ({
  root,
  caller: caller(),
  capabilities: [],
  constraints: [],
  now,
  ...options,
});

const active = (options: Partial<OperationContext> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "workit-revport-"));
  writeFileSync(join(root, "a.ts"), "before");
  const store = new TaskStore(root);
  const core = new WorkitCore(store, context(root, options));
  const started = core.task(taskStartRequest());
  if (!started.ok) throw new Error(started.error);
  const task = store.readTask((started.data as { id: string }).id);
  const workspace = store.readWorkspace();
  if (!task.ok || !workspace.ok || !workspace.data) throw new Error("active state missing");
  return { root, store, core, task: task.data, workspace: workspace.data };
};

test("the expectedTaskRevision alias is gone", () => {
  const value = active();
  try {
    const workspace = value.store.readWorkspace();
    if (!workspace.ok || !workspace.data) throw new Error("workspace missing");
    const result = value.store.mutateTaskAndWorkspace({
      taskId: value.task.id,
      expectedTaskRevision: value.task.revision,
      expectedWorkspaceRevision: workspace.data.revision,
      task: (current: unknown) => success(null, null, current as never),
      workspace: (current: unknown, mutation: { revision: string }) =>
        success(mutation.revision, mutation.revision, current as never),
    } as never);
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
  } finally {
    rmSync(value.root, { recursive: true, force: true });
  }
});

test("rewriteRecordRefs drops, nulls, and remaps by schema shape", () => {
  const keep = { kind: "file", path: "a.ts", digest: null } as Ref;
  const drop = { kind: "host", host: "opencode", handle: "s" } as Ref;
  const record = {
    kind: "record",
    collection: "evidence",
    id: "00000000-0000-4000-8000-0000000000e1",
  } as Ref;
  const dropIt = (ref: Ref): Ref | null => (ref.kind === "host" ? null : ref);
  expect(rewriteRecordRefs([keep, drop], z.array(refSchema), dropIt)).toEqual([keep]);
  expect(rewriteRecordRefs(drop, refSchema, dropIt)).toBeNull();
  expect(rewriteRecordRefs(keep, refSchema, dropIt)).toEqual(keep);
  expect(
    rewriteRecordRefs({ nested: [record, drop] }, z.object({ nested: z.array(refSchema) }), dropIt),
  ).toEqual({ nested: [record] });
  const rename = (ref: Ref): Ref | null =>
    ref.kind === "record" ? { ...ref, id: "00000000-0000-4000-8000-0000000000e2" } : ref;
  expect(rewriteRecordRefs([record], z.array(refSchema), rename)).toEqual([
    {
      kind: "record",
      collection: "evidence",
      id: "00000000-0000-4000-8000-0000000000e2",
    },
  ]);
  expect(refSchema.safeParse(keep).success).toBe(true);
});
