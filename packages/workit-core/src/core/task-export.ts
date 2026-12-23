// The portable copy of a task that `workit handoff --task` prints.
import {
  exportBundleSchema,
  failure,
  rewriteRecordRefs,
  sha256,
  success,
  taskRecordSchema,
  type ExportBundle,
  type Ref,
  type Result,
  type TaskRecord,
  type Utc,
} from "./task-contract";
import type { TaskReader } from "./task-read";

/** Host and external references mean nothing in another checkout. */
const portableRef = (ref: Ref): Ref | null =>
  ref.kind === "file" || ref.kind === "record" ? ref : null;

/** `taskId` with a digest over its content, without what only this checkout or host can read. */
export function exportTask(
  store: TaskReader,
  taskId: string,
  exportedAt: Utc,
): Result<ExportBundle> {
  const task = store.readTask(taskId);
  if (!task.ok) return task;
  const workspace = store.readWorkspace();
  if (!workspace.ok) return workspace;
  if (!workspace.data) return failure("not_found", "workspace not found");
  // Schema-driven, so a new field that holds a reference cannot leak one.
  const portable = rewriteRecordRefs(task.data, taskRecordSchema, portableRef) as TaskRecord;
  const bundle = {
    schemaVersion: 1 as const,
    exportedAt,
    sourceWorkspaceId: workspace.data.id,
    // A candidate can hold paths and digests of this machine's environment.
    task: { ...portable, candidates: [] },
  };
  const checked = exportBundleSchema.safeParse({ ...bundle, digest: sha256(bundle) });
  return checked.success
    ? success(task.data.revision, workspace.data.revision, checked.data)
    : failure("storage_error", "portable export bundle is invalid");
}
