import { TaskStore } from "@workit-dev/core/src/core";
import { sessionCompactContext, unfinishedTaskOffer } from "@workit-dev/core/hooks";

/** The lines the V2 lifecycle keeps in a continued worker's scope description, in full: a lead's own stay. */
export const CONTINUATION_LINE = /^(?:RUN: \d+|CONTINUING CALL: \S+)$/u;

export const compactContextFor = (root: string, sessionID: string): string | null => {
  try {
    return sessionCompactContext(
      new TaskStore(root),
      { host: "opencode", handle: sessionID },
      {
        root,
        caller: { host: "opencode", actor: sessionID },
        capabilities: [],
        constraints: [],
        now: () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      },
    );
  } catch {
    return null;
  }
};

export const unfinishedTaskOfferFor = (
  root: string,
  host: string,
  sessionID: string,
): string | null => {
  try {
    const listed = new TaskStore(root).listTaskIndex();
    return listed.ok ? unfinishedTaskOffer(listed.data, { host, handle: sessionID }) : null;
  } catch {
    return null;
  }
};

export const workerContextFor = (
  root: string,
  sessionID: string,
  parentID: string,
  directChildren?: Map<string, string>,
): string | null => {
  if (directChildren?.get(sessionID) !== parentID) return null;
  try {
    const store = new TaskStore(root);
    const listed = store.listTaskIndex();
    if (!listed.ok) return null;
    for (const entry of listed.data) {
      const bound = entry.sessions.find(
        (item) => item.workerId !== null && item.host === "opencode" && item.handle === sessionID,
      );
      if (!bound) continue;
      const task = store.readTask(entry.id);
      if (!task.ok) return null;
      const worker = task.data.workers.find((item) => item.id === bound.workerId);
      if (!worker) continue;
      const { scope } = worker.data.assignment;
      const lines = scope.description.split("\n").filter((line) => !CONTINUATION_LINE.test(line));
      return JSON.stringify({
        taskId: task.data.id,
        workerId: worker.id,
        session: { kind: "host", host: "opencode", handle: sessionID },
        role: worker.data.assignment.role,
        scope: { ...scope, description: lines.join("\n") },
        readOnly: worker.data.assignment.role !== "implementer",
        stoppingCondition: worker.data.assignment.stoppingCondition,
      });
    }
  } catch {
    return null;
  }
  return null;
};
