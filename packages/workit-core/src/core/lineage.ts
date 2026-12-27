// Who a caller is on a task, and what it may do there (#1205). A caller is the
// lead, a helper the host named by worker id (the pre-binding path, behaving
// exactly as before), or a bound session: a worker whose binding names its
// task and repository, or a judge (reviewer binding, no assigned worker) that
// may record findings and report as itself on the lead's task.
// A binding is a claim: the repository is recomputed from the store on every
// call and the task and worker are checked against the ledger. Every refusal
// text here ends in the retry that passes.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { StoreLocation } from "../store/paths";
import {
  failure,
  id,
  success,
  workerBindingSchema,
  type Result,
  type TaskRecord,
  type WorkerBinding,
} from "./task-contract";
import { BINDING_PREFIX, decodeBinding, unquoted } from "./worker-binding";

export const ONLY_OWN_REPORT = "workers can submit only their own report";

/** What a judge, or a worker outside its task's checkout, may do. */
const BOUND_ACTIONS: ReadonlySet<string> = new Set([
  "finding.record",
  "task.inspect",
  "worker.report",
]);

type BoundCaller = {
  workerId: string;
  taskId: string;
  binding: WorkerBinding;
  /** The task belongs to another checkout of the same repository. */
  sibling: boolean;
};

export type Lineage =
  | { kind: "lead" }
  | { kind: "helper"; workerId: string }
  | ({ kind: "worker" } & BoundCaller)
  | ({ kind: "judge" } & BoundCaller)
  | { kind: "refused"; code: "permission_denied"; text: string };

type Bound = Extract<Lineage, { kind: "worker" | "judge" }>;
export type BindingRefused = Extract<Lineage, { kind: "refused" }>;
type Refused = BindingRefused;
export type ParsedBinding = WorkerBinding | BindingRefused | null;

export const isBindingRefused = (value: ParsedBinding): value is BindingRefused =>
  value !== null && "kind" in value && value.kind === "refused";

/**
 * The repository a store belongs to: a hash of the real path of the git
 * common dir every worktree shares (the folder store outside git), never a
 * checkout path, a workspace id or a remote.
 */
export function repoIdentity(location: StoreLocation): string {
  const anchor = location.shared ? path.dirname(location.dir) : location.dir;
  let real = anchor;
  try {
    real = fs.realpathSync.native(anchor);
  } catch {}
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

export function mintBinding(input: Omit<WorkerBinding, "v">): Result<WorkerBinding> {
  const parsed = workerBindingSchema.safeParse({ v: 1, ...input });
  return parsed.success
    ? success(null, null, parsed.data)
    : failure("invalid_input", `worker binding is invalid: ${parsed.error.issues[0]?.message}`);
}

/**
 * The one unquoted `BINDING:` line of a prompt: fenced code blocks and `>`
 * quotes are ignored so cited bindings cannot collide with a session's own.
 * Returns null when absent or a single malformed line; fails closed with a
 * refusal when multiple distinct `BINDING:` lines appear.
 */
export function parseBindingLine(prompt: string): ParsedBinding {
  const payloads = new Set(
    unquoted(prompt)
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.startsWith(BINDING_PREFIX))
      .map((line) => line.slice(BINDING_PREFIX.length).trim()),
  );
  if (payloads.size === 0) return null;
  if (payloads.size > 1)
    return refused(
      `prompt carries ${payloads.size} distinct BINDING: lines; refusing to resolve lineage (a bound session must carry exactly one BINDING: line)`,
    );
  return decodeBinding([...payloads][0]);
}

const reportCommand = (workerId: string, taskId: string | null): string =>
  `\`workit worker report ${workerId} --task ${taskId ?? "<task-id>"}\``;

const refused = (text: string): Refused => ({ kind: "refused", code: "permission_denied", text });

/**
 * Whether `binding` reaches task `taskId` of the store whose repository is
 * `repo`: a refusal, or null. `taskId` undefined checks the repository only.
 */
export function bindingRefusal(
  binding: WorkerBinding,
  repo: string | null,
  taskId?: string,
): Refused | null {
  const retry = reportCommand(binding.workerId, binding.taskKey);
  if (binding.repo !== repo)
    return refused(
      `worker binding is for repository ${binding.repo}, but this checkout's store is repository ${repo ?? "(unresolved)"}: run it from the worktree your brief names, e.g. ${retry}`,
    );
  if (binding.taskKey === null)
    return refused(
      `worker binding ${binding.workerId} names no task yet: ask the lead to assign you (\`workit worker assign\`) and relaunch with the brief it renders, then run ${retry}`,
    );
  if (taskId !== undefined && taskId !== binding.taskKey)
    return refused(
      `worker ${binding.workerId} is bound to task ${binding.taskKey}, not ${taskId}: address your own task, e.g. ${retry}`,
    );
  return null;
}

/** Whether a bound caller reaches task `taskId` from any checkout of repository `repo`. */
export const bindingReaches = (
  binding: WorkerBinding | null,
  repo: string | null,
  taskId: string,
): boolean => binding !== null && bindingRefusal(binding, repo, taskId) === null;

/**
 * The caller's lineage on `task`. Without a binding it is the lead or the
 * helper the host named, as before bindings existed. With one, a host-named
 * worker must be the binding's; a reviewer binding with no worker named is a
 * judge, whose worker id is synthetic until its first report records it.
 */
export function resolveChild(input: {
  binding: ParsedBinding;
  workerId: string | null;
  repo: string | null;
  task: TaskRecord;
  workspaceId: string | null;
  /** The trusted caller session: a judge is never its own lead. */
  actor: string;
}): Lineage {
  const { binding, workerId, task } = input;
  if (isBindingRefused(binding)) return binding;
  if (binding === null) return workerId === null ? { kind: "lead" } : { kind: "helper", workerId };
  const refusal = bindingRefusal(binding, input.repo, task.id);
  if (refusal) return refusal;
  const retry = reportCommand(binding.workerId, task.id);
  const row = task.workers.find((entry) => entry.id === binding.workerId);
  const bound: BoundCaller = {
    workerId: binding.workerId,
    taskId: task.id,
    binding,
    sibling: task.workspaceId !== input.workspaceId,
  };
  if (workerId !== null) {
    if (workerId !== binding.workerId)
      return refused(
        `this session is worker ${workerId}, but its binding names worker ${binding.workerId}: relaunch with the brief for ${workerId}, or run ${retry}`,
      );
    if (!row)
      return refused(
        `worker ${binding.workerId} is not assigned on task ${task.id}: ask the lead to assign you (\`workit worker assign\`), then run ${retry}`,
      );
    return { kind: "worker", ...bound };
  }
  if (binding.role !== "reviewer")
    return refused(
      `a ${binding.role} binding needs its worker id: relaunch from the brief the lead renders after \`workit worker assign\`, then run ${retry}`,
    );
  if (binding.lead !== null && input.actor === binding.lead)
    return refused(
      `session ${input.actor} is the lead of task ${task.id}, so it cannot judge its own work: spawn a reviewer or verifier subagent (workit-verifier, workit-reviewer) to judge and report`,
    );
  if (!id.safeParse(binding.workerId).success)
    return refused(
      `judge binding ${binding.workerId} has no minted worker id: relaunch the judge so the host mints its binding, then run ${retry}`,
    );
  if (
    row &&
    (row.data.state !== "stopped" ||
      (row.data.coordinator?.kind === "host" ? row.data.coordinator.handle : null) !== binding.lead)
  )
    return refused(
      `worker ${binding.workerId} is an assigned worker on task ${task.id}, not a judge: the host must name it as the worker; then run ${retry}`,
    );
  return { kind: "judge", ...bound };
}

const isBound = (lineage: Lineage): lineage is Bound =>
  lineage.kind === "worker" || lineage.kind === "judge";

/**
 * The refusal of `action` (`family.action`) for `lineage`, or null: a judge, and a worker
 * outside its task's checkout, only record findings, inspect the
 * task and report (decision 420f3463 item 7); everyone else as before.
 */
export function authorizeAction(lineage: Lineage, action: string): Result<never> | null {
  if (lineage.kind === "refused") return failure(lineage.code, lineage.text);
  if (!isBound(lineage) || (lineage.kind === "worker" && !lineage.sibling)) return null;
  if (BOUND_ACTIONS.has(action)) return null;
  const who = lineage.kind === "judge" ? "a judge" : "a worker outside its task's checkout";
  return failure(
    "permission_denied",
    `${who} may only record findings, inspect its task and report; ${action} is the lead's: report instead with ${reportCommand(lineage.workerId, lineage.taskId)}`,
  );
}

/** The refusal of worker `request.workerId`'s report on task `request.taskId`, or null. */
export function authorizeReport(
  lineage: Lineage,
  request: { taskId: string; workerId: string },
): Result<never> | null {
  if (lineage.kind === "refused") return failure(lineage.code, lineage.text);
  if (lineage.kind === "lead") return failure("permission_denied", ONLY_OWN_REPORT);
  if (lineage.kind === "helper")
    return lineage.workerId === request.workerId
      ? null
      : failure("permission_denied", ONLY_OWN_REPORT);
  const retry = reportCommand(lineage.workerId, lineage.taskId);
  if (request.taskId !== lineage.taskId)
    return failure(
      "permission_denied",
      `worker ${lineage.workerId} is bound to task ${lineage.taskId}, not ${request.taskId}: report on your own task with ${retry}`,
    );
  if (request.workerId !== lineage.workerId)
    return failure("permission_denied", `${ONLY_OWN_REPORT}: report as yourself with ${retry}`);
  return null;
}
