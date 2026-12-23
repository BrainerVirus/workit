import {
  TOOL_FAMILIES,
  WorkitCore,
  TaskStore,
  failure,
  parseAdvertisedOperation,
  success,
  type OperationFamily,
  type ToolFamily,
  type OperationContext,
  type ContractResult as Result,
  type Entry,
  type TaskRecord,
  type Worker,
} from "@workit-dev/core/src/core";
import { repoIdentity, resolveChild } from "@workit-dev/core/src/core/lineage";
import type { WorkerBinding } from "@workit-dev/core/src/core/worker-binding";
import type { NativeWorkerVerifier } from "@workit-dev/core/src/core/workers";
import { childSessionId } from "@workit-dev/core/src/host-session";
import { createContextTool } from "./context";

type SessionLookup = {
  session: {
    get: (input: { path: { id: string } }) => Promise<{ data?: SessionInfo }>;
  };
};

type SessionInfo = { id?: string; parentID?: string; directory?: string };

const sessionParent = (session: unknown): string | undefined | null => {
  if (typeof session !== "object" || session === null) return null;
  if (!Object.prototype.hasOwnProperty.call(session, "parentID")) return undefined;
  const parentID = (session as SessionInfo).parentID;
  return typeof parentID === "string" && parentID.length > 0 ? parentID : null;
};

export type DirectChildren = Map<string, string>;
const output = (value: unknown): string => JSON.stringify(value, null, 2);

const sessionData = async (client: SessionLookup | undefined, sessionID: string) => {
  if (!client) return null;
  try {
    const result = await client.session.get({ path: { id: sessionID } });
    const data = result.data;
    if (!data || data.id !== sessionID || typeof data.directory !== "string" || !data.directory)
      return null;
    return data;
  } catch {
    return null;
  }
};

import { sameWorkspace } from "../shared/session";

const hostRef = (handle: string) => ({ kind: "host" as const, host: "opencode" as const, handle });

export const opencodeCapabilities = () => [
  {
    name: "direct_child_workers",
    surface: "task",
    assurance: "enforced" as const,
    reason: "nested native task launches are denied and observed child sessions are parent-bound",
    refs: [hostRef("task")],
  },
  {
    name: "fresh-context-review",
    surface: "task",
    assurance: "agent_guided" as const,
    reason:
      "independent review runs as a native direct-child session; evidence evaluation enforces creator and duplicate-reviewer exclusion",
    refs: [hostRef("task")],
  },
  {
    name: "known_product_writes",
    surface: "write/edit/bash",
    assurance: "unavailable" as const,
    reason:
      "file writes are host-policy; OpenCode native permissions govern them, workit no longer gates write tools",
    refs: [hostRef("tool.execute.before")],
  },
  {
    name: "arbitrary_shell_write",
    surface: "unobservable_shell",
    assurance: "agent_guided" as const,
    reason: "OpenCode does not expose a reliable interception boundary for every shell mutation",
    refs: [hostRef("tool.execute.before")],
  },
];

export const nativeWorkerFor = (
  directChildren: DirectChildren,
  actor: string,
): NativeWorkerVerifier => ({
  verifyWorker: ({ expected, caller }) => {
    if (caller.host !== "opencode" || caller.actor !== actor || !expected.session)
      return failure("permission_denied", "native worker observation is unavailable");
    if (expected.session.kind !== "host" || directChildren.get(expected.session.handle) !== actor)
      return failure("permission_denied", "worker lineage is not an exact direct child");
    return success(null, null, {
      kind: "host_observed",
      host: "opencode",
      session: hostRef(expected.session.handle),
      workerId: expected.workerId,
    });
  },
});

/** The dispatch coordinator is persisted for restart safety. Records created
 * before that field existed fall back to their original task creator. */
export const workerCoordinatorFor = (task: TaskRecord, worker: Entry<Worker>): string | null => {
  const coordinator = worker.data.coordinator ?? task.intent.provenance.session;
  return coordinator?.kind === "host" && coordinator.host === "opencode"
    ? coordinator.handle
    : null;
};

/** The pre-binding identity: a running worker of this exact live direct child. */
const legacyWorkerIdFor = (
  tasks: TaskRecord[],
  child: string,
  parentID: string,
  directChildren: DirectChildren,
): string | null => {
  if (directChildren.get(child) !== parentID) return null;
  const matches = tasks.flatMap((task) =>
    task.status === "active"
      ? task.workers.filter(
          (worker) =>
            worker.data.state === "running" &&
            worker.data.session?.kind === "host" &&
            worker.data.session.host === "opencode" &&
            worker.data.session.handle === child &&
            workerCoordinatorFor(task, worker) === parentID,
        )
      : [],
  );
  return matches.length === 1 ? matches[0].id : null;
};

/**
 * Who an OpenCode session is to the Workit tools (#1205). A lead has no
 * parent. A child is the worker or judge whose persisted binding names its
 * session and its parent as lead (core/lineage.ts), so it survives a plugin
 * restart; else a running worker of a live direct child (launches before
 * bindings); else unbound, left to the child-identity allow-list.
 */
export type ToolCaller =
  | { kind: "lead" }
  | { kind: "bound"; actor: string; workerId: string | null; binding: WorkerBinding }
  | { kind: "legacy"; workerId: string }
  | { kind: "unbound" }
  | { kind: "refused"; text: string };

export const toolCallerFor = (
  store: TaskStore,
  child: string,
  parentID: string | undefined,
  directChildren: DirectChildren,
): ToolCaller => {
  if (parentID === undefined) return { kind: "lead" };
  const live = directChildren.get(child);
  if (live !== undefined && live !== parentID) return { kind: "unbound" };
  const tasks = store.listTasks();
  if (!tasks.ok) return { kind: "unbound" };
  // A worker's row carries the child's own session; a judge's, its `<lead>:<child>` identity.
  const judgeActor = childSessionId(parentID, child);
  const bound = tasks.data.flatMap((task) =>
    task.status === "active"
      ? task.workers.flatMap((worker) => {
          const binding = worker.data.binding;
          const handle = worker.data.session?.kind === "host" ? worker.data.session.handle : null;
          const judge = handle === judgeActor && binding?.role === "reviewer";
          return binding &&
            binding.lead === parentID &&
            workerCoordinatorFor(task, worker) === parentID &&
            (judge || (handle === child && worker.data.state === "running"))
            ? [{ task, binding, judge }]
            : [];
        })
      : [],
  );
  if (bound.length === 1) {
    const { task, binding, judge } = bound[0];
    const location = store.location();
    const workspace = store.readWorkspace();
    const actor = judge ? judgeActor : child;
    const lineage = resolveChild({
      binding,
      workerId: judge ? null : binding.workerId,
      repo: location.ok ? repoIdentity(location.data) : null,
      task,
      workspaceId: workspace.ok ? (workspace.data?.id ?? null) : null,
      actor,
    });
    if (lineage.kind === "refused") return { kind: "refused", text: lineage.text };
    if (lineage.kind === "worker" || lineage.kind === "judge")
      return { kind: "bound", actor, workerId: judge ? null : lineage.workerId, binding };
  }
  const workerId = legacyWorkerIdFor(tasks.data, child, parentID, directChildren);
  return workerId === null ? { kind: "unbound" } : { kind: "legacy", workerId };
};

/** A bound caller's `workit_worker report` names its own worker when the call leaves it out. */
export const boundInput = (
  family: OperationFamily,
  input: unknown,
  binding: WorkerBinding,
): unknown => {
  if (family !== "worker" || typeof input !== "object" || input === null) return input;
  const fields = input as Record<string, unknown>;
  return fields.action === "report" && fields.workerId === undefined
    ? { ...fields, workerId: binding.workerId }
    : input;
};

/** A host-native tool body. OpenCode V2 advertises the input schema from
 * `shared/tools.ts`; this object only carries the execution. */
export type NativeTool = {
  description: string;
  execute: (args: any, context: { directory: string; sessionID: string }) => Promise<string>;
};

export type WorkitToolOptions = {
  client?: SessionLookup;
  directChildren?: DirectChildren;
};

export const createWorkitTools = ({
  client,
  directChildren = new Map<string, string>(),
}: WorkitToolOptions = {}): Record<string, NativeTool> => {
  const make = (family: ToolFamily): NativeTool => ({
    description: `Workit ${family} operations backed by the shared task contract.`,
    execute: async (args, context) => {
      if (!client) {
        const parsed = parseAdvertisedOperation(family, args, "opencode");
        return output(
          parsed.ok
            ? failure("permission_denied", "OpenCode native session observation unavailable")
            : parsed,
        );
      }
      const data = await sessionData(client, context.sessionID);
      if (data === null || !sameWorkspace(context.directory, data.directory ?? ""))
        return output(failure("permission_denied", "OpenCode session observation unavailable"));
      const parentID = sessionParent(data);
      if (parentID === null)
        return output(failure("permission_denied", "OpenCode session parentage is malformed"));
      const store = new TaskStore(context.directory);
      const caller = toolCallerFor(store, context.sessionID, parentID, directChildren);
      if (caller.kind === "refused") return output(failure("permission_denied", caller.text));
      const bound = caller.kind === "bound" ? caller : null;
      const parsed = parseAdvertisedOperation(
        family,
        bound ? boundInput(family, args, bound.binding) : args,
        "opencode",
      );
      if (!parsed.ok) return output(parsed);
      const workerId = caller.kind === "legacy" ? caller.workerId : (bound?.workerId ?? null);
      const readOnlyChild =
        caller.kind === "unbound" &&
        family === "task" &&
        (parsed.data as { action?: unknown }).action === "inspect";
      if (caller.kind === "unbound" && !readOnlyChild)
        return output(
          failure("permission_denied", "OpenCode child session has no validated Workit worker"),
        );
      const operationContext: OperationContext = {
        root: context.directory,
        caller: { host: "opencode", actor: bound?.actor ?? context.sessionID },
        capabilities: opencodeCapabilities(),
        constraints: [],
        now: () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        workerId,
        ...(bound ? { binding: bound.binding } : {}),
        ...(readOnlyChild ? { readOnlyChild } : {}),
        nativeWorker: nativeWorkerFor(directChildren, context.sessionID),
      };
      const core = new WorkitCore(store, operationContext);
      const run = core[family] as unknown as (request: unknown) => Result<unknown>;
      const result = run.call(core, parsed.data);
      return output(result);
    },
  });
  const tools = Object.fromEntries(
    TOOL_FAMILIES.map((family) => [`workit_${family}`, make(family)]),
  );
  return {
    ...tools,
    workit_context: createContextTool(),
  };
};
