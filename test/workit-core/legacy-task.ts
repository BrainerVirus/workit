// A task as the 3.3.0 engine wrote it: judged high with an open product choice
// and a needed plan, with reported and observed evidence, a candidate, a fixed
// finding, a worker report citing evidence, a limitation and an import origin.
// Recorded with the real 3.3.0 verbs; Workit 4 has none of them left to write one.
import { TaskStore } from "@/packages/workit-core/src/core";
import legacy from "./fixtures/task-3.3.0.json" with { type: "json" };
import { rewriteTaskLog } from "./store-files";

/** The branch task of `root`, holding that record. */
export const legacyTask = (root: string) => {
  const store = new TaskStore(root);
  const found = store.implicitTask({
    provenance: { kind: "host_observed", host: "workit_cli", session: null, workerId: null },
  });
  const key = store.currentKey();
  if (!found.ok || !found.data || !key.ok) throw new Error("no implicit task");
  const { id, workspaceId, createdAt } = found.data.task;
  const record = {
    ...(JSON.parse(
      JSON.stringify(legacy).replaceAll(legacy.id, id).replaceAll(legacy.workspaceId, workspaceId),
    ) as typeof legacy),
    createdAt,
    updatedAt: createdAt,
  };
  rewriteTaskLog(root, id, record, { data: { record, key: key.data } });
  return { store: new TaskStore(root), taskId: id, record };
};
