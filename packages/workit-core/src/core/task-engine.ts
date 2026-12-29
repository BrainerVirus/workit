import {
  CHECK_OBSERVATION_PATH,
  canonicalJson,
  checkObservationSchema,
  failure,
  decisionDigest,
  id as uuidSchema,
  newId,
  resolveIdRef,
  success,
  workerBindingSchema,
  type Candidate,
  type Caller,
  type CheckObservation,
  type Decision,
  type Entry,
  type Evidence,
  type Finding,
  type MergedPrProof,
  provenanceSchema,
  type Ref,
  type Result,
  type Scope,
  type TaskRecord,
  type TaskBrief,
  type TaskListItem,
  type TaskSummary,
  type TaskView,
  type Utc,
  type Provenance,
  type Worker,
  type WorkerBinding,
  type WorkerReport,
  type OperationFamily,
  type WorkspaceRecord,
  scopeCovers as bindingCovers,
  scopeGap,
} from "./task-contract";
import { parseOperation } from "./operations";
import {
  explainInvalidOperation,
  inputNotes,
  normalizeOperationInput,
  withInputNotes,
} from "./operation-input";
import { TaskStore, type TaskMutation } from "./task-store";
import {
  compactContext,
  contextRootError,
  environment,
  helperEntry,
  helperTaskGuard,
  sameSession,
  taskView,
  type OperationContext,
} from "./task-view";
import { defaultLockTimeout } from "./store-lock";
import {
  ONLY_OWN_REPORT,
  authorizeAction,
  authorizeReport,
  bindingRefusal,
  repoIdentity,
  resolveChild,
  type Lineage,
} from "./lineage";
import {
  workerBlocksTransition,
  type HostSession,
  type NativeWorkerObservation,
  type NativeWorkerVerification,
  type NativeWorkerVerifier,
} from "./workers";
import {
  boundTaskSummary,
  captureCandidate,
  treeFreshness,
  type Freshness,
  evaluateEvidence,
  verifyDecisionContentAtRoot,
} from "./task-evaluation";
import { mergedPrProofForFinding, staleCheckReason } from "./finding-pr";

export type { OperationContext } from "./task-view";

export type ObserveCheckRequest = {
  taskId: string;
  /** Omit to retry over concurrent writers (S2b); a value is strict compare-and-swap. */
  expectedRevision?: string;
  observation: CheckObservation;
};

/** parseOperation whose invalid_input names each key's fix and one valid payload (B5). */
const parseRequest = (family: OperationFamily, request: unknown) => {
  const parsed = parseOperation(family, request);
  if (parsed.ok || parsed.code !== "invalid_input") return parsed;
  return explainInvalidOperation(family, request) ?? parsed;
};

const provenance = (
  context: OperationContext,
  kind: "host_observed" | "agent_reported" = context.provenanceKind ?? "host_observed",
) => ({
  kind,
  host: context.caller.host,
  session: { kind: "host" as const, host: context.caller.host, handle: context.caller.actor },
  workerId: context.workerId ?? null,
});

/** A worker's report as sent. */
type ReportInput = Omit<WorkerReport, "evidenceIds">;

type WorkerRowPatch = {
  state?: Worker["state"];
  report?: WorkerReport | null;
  scopeDescription?: string;
  recordedAt?: Utc;
};

const hostHandleOf = (ref: Ref | null | undefined): string | null =>
  ref?.kind === "host" ? ref.handle : null;

const sameHostRef = (left: Ref | null | undefined, right: HostSession): boolean =>
  left?.kind === "host" && left.host === right.host && left.handle === right.handle;

/** Whether `entry` is a registered judge row (never an assigned worker). */
const isRegisteredJudge = (entry: Entry<Worker>): boolean =>
  entry.data.assignment.role === "reviewer" &&
  entry.data.state === "stopped" &&
  entry.data.session?.kind === "host" &&
  entry.provenance.workerId === null;

/**
 * Whether worker session handle `workerHandle` corresponds to judge handle
 * `judgeHandle` (equal, or `<lead>:<workerHandle>` for any known lead).
 */
const sameChildAsJudge = (
  workerHandle: string,
  judgeHandle: string,
  leads: readonly (string | null | undefined)[],
): boolean =>
  workerHandle === judgeHandle ||
  leads.some(
    (lead) =>
      typeof lead === "string" && lead.length > 0 && judgeHandle === `${lead}:${workerHandle}`,
  );

type NativeWorkerBinding = {
  owner: object;
  store: TaskStore;
  root: string;
  caller: Caller;
};
type WorkerAuthority = {
  taskId: string;
  workspaceId: string;
  workerId: string;
  expectedRevision: string;
  expectedWorkspaceRevision: string;
  state: NativeWorkerObservation["state"];
  session: NativeWorkerObservation["session"];
  report: NativeWorkerObservation["report"] | null;
  provenance: Provenance;
  owner: object;
  store: TaskStore;
  root: string;
  caller: Caller;
};
type VerifiedWorker = object;
const verifiedWorkers = new WeakMap<object, WorkerAuthority>();

const sameValue = (left: unknown, right: unknown): boolean => {
  try {
    return canonicalJson(left) === canonicalJson(right);
  } catch {
    return false;
  }
};

const validNativeProvenance = (
  value: unknown,
  caller: Caller,
  expected: Pick<NativeWorkerObservation, "workerId" | "session">,
): value is Provenance => {
  if (!provenanceSchema.safeParse(value).success) return false;
  const observed = value as Provenance;
  return (
    observed.kind === "host_observed" &&
    observed.host === caller.host &&
    observed.workerId === expected.workerId &&
    sameValue(observed.session, expected.session)
  );
};

const verifyNativeWorker = (
  verifier: NativeWorkerVerifier | undefined,
  input: NativeWorkerVerification,
  binding: NativeWorkerBinding,
): Result<VerifiedWorker> => {
  if (!verifier) return failure("permission_denied", "native worker verifier is unavailable");
  let result: Result<Provenance>;
  try {
    result = verifier.verifyWorker(input);
  } catch (error) {
    return failure("permission_denied", `native worker observation failed: ${String(error)}`);
  }
  const expected = input.expected;
  if (!result.ok || !validNativeProvenance(result.data, input.caller, expected))
    return failure("permission_denied", "native worker observation was not attested");
  const token = {};
  verifiedWorkers.set(token, {
    taskId: expected.taskId,
    workspaceId: expected.workspaceId,
    workerId: expected.workerId,
    expectedRevision: expected.expectedRevision,
    expectedWorkspaceRevision: expected.expectedWorkspaceRevision,
    state: expected.state,
    session: expected.session,
    report: expected.report ?? null,
    provenance: result.data,
    ...binding,
  });
  return success(null, null, token);
};

const takeWorker = (
  token: VerifiedWorker,
  binding: NativeWorkerBinding,
  expected: NativeWorkerObservation,
): WorkerAuthority | null => {
  const value = verifiedWorkers.get(token);
  verifiedWorkers.delete(token);
  if (!value) return null;
  if (
    value.owner !== binding.owner ||
    value.store !== binding.store ||
    value.root !== binding.root ||
    value.root !== value.store.root ||
    !sameValue(value.caller, binding.caller) ||
    value.taskId !== expected.taskId ||
    value.workerId !== expected.workerId ||
    value.expectedRevision !== expected.expectedRevision ||
    value.expectedWorkspaceRevision !== expected.expectedWorkspaceRevision ||
    value.state !== expected.state ||
    !sameValue(value.session, expected.session) ||
    !sameValue(value.report, expected.report ?? null)
  )
    return null;
  return value;
};

type ObserveWorkerLifecycleInput = NativeWorkerObservation & {
  store: TaskStore;
  authority: VerifiedWorker;
  authorityOwner: object;
  caller: Caller;
  now?: Utc;
};

const applyWorkerLifecycle = (input: ObserveWorkerLifecycleInput): Result<Entry<Worker>> => {
  if (!input.store || !input.authority || !input.authorityOwner)
    return failure("invalid_input", "native worker observation preconditions are required");
  const authority = takeWorker(
    input.authority,
    {
      owner: input.authorityOwner,
      store: input.store,
      root: input.store.root,
      caller: input.caller,
    },
    input,
  );
  if (!authority) return failure("permission_denied", "native worker observation is not verified");

  const task = input.store.readTask(input.taskId);
  if (!task.ok) return task;
  const workspace = input.store.readWorkspace();
  if (!workspace.ok) return workspace;
  if (!workspace.data) return failure("not_found", "workspace not found");
  if (
    task.data.workspaceId !== authority.workspaceId ||
    workspace.data.id !== authority.workspaceId
  )
    return failure("recovery_required", "worker workspace binding is invalid");
  const entry = task.data.workers.find((candidate) => candidate.id === input.workerId);
  if (!entry) return failure("not_found", "worker not found");
  if (task.data.status === "closed")
    return failure("invalid_transition", "closed task cannot observe workers");
  if (task.data.status === "paused" && (input.state === "running" || input.state === "cancelling"))
    return failure("invalid_transition", "paused task cannot run a worker");
  // Compare-and-swap first: a stale observation (another process launched
  // and observed this worker meanwhile) must not pass as a no-op below.
  if (input.expectedRevision !== task.data.revision)
    return failure("revision_conflict", "worker observation is stale; re-read the task", {
      expectedRevision: input.expectedRevision,
      actualRevision: task.data.revision,
    });
  if (input.report && input.state !== "stopped")
    return failure("invalid_input", "worker reports require a stopped worker");
  if (
    (input.state === "running" || input.state === "cancelling" || input.state === "stopped") &&
    !input.session
  )
    return failure("invalid_input", "running worker observations require a session");
  if (entry.data.session && !sameValue(entry.data.session, input.session))
    return failure("permission_denied", "worker session does not match its assignment");
  // `unknown` from `assigned` records a launch whose outcome was never
  // observed (its launcher died); the lead must cancel before a relaunch.
  if (
    entry.data.state === "assigned" &&
    input.state !== "running" &&
    input.state !== "stopped" &&
    input.state !== "unknown"
  )
    return failure("invalid_transition", "worker has not started");
  if (input.state === "running" && entry.data.state === "stopped")
    return failure("invalid_transition", "stopped worker cannot run again");
  const terminalCancel = entry.data.state === "cancelling" && input.state === "running";
  // The first observation replaces the assigning provenance with the child's,
  // so the assigning coordinator session is kept on the worker: a restarted
  // host still attributes the running child to its coordinator.
  const coordinator =
    entry.data.coordinator ??
    (entry.data.state === "assigned" && entry.provenance.session?.kind === "host"
      ? entry.provenance.session
      : undefined);
  const nextEntry = {
    ...entry,
    recordedAt: input.now ?? entry.recordedAt,
    provenance: authority.provenance,
    data: {
      ...entry.data,
      ...(coordinator ? { coordinator } : {}),
      state: terminalCancel ? ("cancelling" as const) : input.state,
      session: input.session,
      report: entry.data.report ?? input.report ?? null,
    },
  } satisfies Entry<Worker>;
  // A no-op observation (same state, same session)
  // must not rewrite the entry: hosts observe on every session event, and a
  // revision bump per event livelocks worker sessions — each call would
  // invalidate the revision the previous call returned.
  if (
    entry.data.state === nextEntry.data.state &&
    sameValue(entry.data.session, input.session) &&
    sameValue(entry.data.report, nextEntry.data.report)
  )
    return success(task.data.revision, workspace.data.revision, entry);
  const changed = input.store.mutateTaskAndWorkspace({
    taskId: task.data.id,
    expectedRevision: input.expectedRevision,
    expectedWorkspaceRevision: input.expectedWorkspaceRevision,
    now: input.now,
    workspace: (current, mutation) => success(mutation.revision, mutation.revision, current),
    task: (current, mutation) =>
      success(mutation.revision, null, {
        ...current,
        workers: current.workers.map((candidate) =>
          candidate.id === nextEntry.id ? { ...nextEntry, recordedAt: mutation.now } : candidate,
        ),
      }),
  });
  if (!changed.ok) return changed;
  const updated = changed.data.task.workers.find((candidate) => candidate.id === input.workerId);
  return updated
    ? success(changed.data.task.revision, changed.data.workspace.revision, updated)
    : failure("recovery_required", "worker disappeared during lifecycle observation");
};

const refsWithinScope = (refs: Ref[], scope: Scope): boolean =>
  refs.every(
    (ref) =>
      ref.kind !== "file" ||
      bindingCovers(scope, { description: "", paths: [ref.path], exclusions: [] }),
  );

/** Actions that take a taskId; without one they apply to the implicit task. */
const TASK_SCOPED_ACTIONS: ReadonlySet<string> = new Set([
  "task.inspect",
  "task.revise",
  "task.progress",
  "task.pause",
  "task.resume",
  "task.close",
  "finding.record",
  "finding.resolve",
  "decision.record",
  "decision.revoke",
  "worker.assign",
  "worker.report",
  "worker.cancel",
]);
/** Worker actions that name their worker: they resolve to that worker's task. */
const NO_HELPER_CONTROL = "helpers cannot cancel or control workers";
const WORKER_ADDRESSED_ACTIONS: ReadonlySet<string> = new Set(["worker.cancel", "worker.report"]);
/** `word` as one POSIX shell word. */
const shellWord = (word: string): string =>
  /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replace(/'/gu, "'\\''")}'`;

/**
 * The exact CLI command that runs worker `request` (cancel or report, with a
 * valid workerId) on `taskId`, so a retry never depends on the branch, nor on
 * the directory it runs from: `checkout` is the task's checkout (#1150), so a
 * shell in another worktree of the repository reaches the same task.
 */
const workerCommand = (taskId: string, request: unknown, checkout?: string): string => {
  const { action, workerId, reason, report } = request as Record<string, unknown>;
  const rest = JSON.stringify({ reason, report });
  const payload = rest === "{}" ? "" : ` --payload '${rest.replace(/'/gu, "'\\''")}'`;
  const cwd = checkout ? ` --cwd ${shellWord(checkout)}` : "";
  return `workit${cwd} worker ${String(action)} ${String(workerId)} --task ${taskId}${payload}`;
};
/**
 * Ids or unambiguous prefixes as full ids. One that matches nothing in `ids`
 * stays as sent, for the caller to refuse by name.
 */
const fullIds = (
  kind: string,
  refs: readonly string[],
  ids: readonly string[],
): Result<string[]> => {
  const out = new Set<string>();
  for (const ref of refs) {
    const found = resolveIdRef(kind, ref, ids);
    if (!found.ok && found.code !== "not_found") return found;
    out.add(found.ok ? found.data : ref);
  }
  return success(null, null, [...out]);
};

/** A report citing findings its worker did not record: which ones, and the report without them. */
const unknownReportFindings = (
  input: { workerId: string; report: ReportInput },
  unknown: readonly string[],
): Result<never> => {
  const { outcome, findingIds } = input.report;
  const known = findingIds.filter((ref) => !unknown.includes(ref));
  const example = JSON.stringify({
    action: "report",
    workerId: input.workerId,
    outcome,
    summary: "<summary as sent>",
    ...(known.length ? { findingIds: known } : {}),
  });
  return failure(
    "invalid_input",
    `worker report references a finding you did not record: ${unknown.join(", ")}; cite only findings you recorded with workit_finding, and name anything else in the summary. Example: ${example}`,
    { guidance: example },
  );
};

/** Recording actions that create the implicit task on first use. */
const CREATING_ACTIONS: ReadonlySet<string> = new Set([
  "task.revise",
  "task.progress",
  "finding.record",
  "decision.record",
  "worker.assign",
]);
/** Commit attempts for a call whose revisions the engine filled (see retryFilledRevisions). */
const REVISION_RETRY_ATTEMPTS = 8;
const retryPause = new Int32Array(new SharedArrayBuffer(4));
/** Which revisions the caller left for the engine to fill from its own read. */
type FilledRevisions = { task: boolean; workspace: boolean };
const filledRevisions = (request: unknown): FilledRevisions => {
  const value = (typeof request === "object" && request !== null ? request : {}) as {
    expectedRevision?: unknown;
    expectedWorkspaceRevision?: unknown;
  };
  return {
    task: value.expectedRevision === undefined,
    workspace: value.expectedWorkspaceRevision === undefined,
  };
};
/**
 * A store compare-and-swap rejection (it carries the actual revision) on a
 * revision the engine filled. A conflict on a caller-supplied revision, or a
 * semantic conflict such as a changed import source, is never retried.
 */
const filledConflict = (result: Result<unknown>, filled: FilledRevisions): boolean =>
  !result.ok &&
  result.code === "revision_conflict" &&
  (("actualRevision" in result.details && filled.task) ||
    ("actualWorkspaceRevision" in result.details && filled.workspace));
/**
 * Re-run `run` while it loses a compare-and-swap race on an engine-filled
 * revision. Each attempt commits at most once and a CAS rejection commits
 * nothing, so a success is applied exactly once. Attempts stop at
 * REVISION_RETRY_ATTEMPTS or once the lock budget has elapsed — so blocking
 * stays within about twice that budget — and end as retryable busy.
 */
const retryFilledRevisions = <T>(filled: FilledRevisions, run: () => Result<T>): Result<T> => {
  if (!filled.task && !filled.workspace) return run();
  let result = run();
  // The deadline starts after the first attempt, so a slow first lock wait
  // still leaves at least one retry.
  const deadline = Date.now() + defaultLockTimeout();
  for (let attempt = 1; filledConflict(result, filled); attempt += 1) {
    if (attempt >= REVISION_RETRY_ATTEMPTS || Date.now() >= deadline)
      return failure("busy", "records kept changing under concurrent writers; retry the call");
    // Jittered backoff de-synchronizes writers that lost the same race.
    Atomics.wait(retryPause, 0, 0, Math.floor(Math.random() * 4 * attempt) + 1);
    result = run();
  }
  return result;
};

const trustedNow = (context: OperationContext): Utc =>
  typeof context.now === "function" ? context.now() : context.now;

export class WorkitCore {
  private readonly authorityOwner = {};
  private readonly store: TaskStore;
  private readonly context: OperationContext;

  constructor(store: TaskStore, context: OperationContext) {
    const binding = context.binding ?? null;
    // A worker binding names its worker; only a reviewer binding with none is a judge.
    this.context =
      binding && binding.role !== "reviewer" && (context.workerId ?? null) === null
        ? { ...context, workerId: binding.workerId }
        : context;
    this.store = store.forCaller(binding);
  }

  /** Optional host actions are coordinator-owned; supervised worker contexts cannot invoke them. */
  public isDelegatedCaller(): boolean {
    return (
      (this.context.workerId !== null && this.context.workerId !== undefined) ||
      (this.context.binding ?? null) !== null
    );
  }

  /** The repository identity of this store, or null when it does not resolve. */
  private repo(): string | null {
    const location = this.store.location();
    return location.ok ? repoIdentity(location.data) : null;
  }

  private lineage(task: TaskRecord, workspace: WorkspaceRecord | null): Lineage {
    return resolveChild({
      binding: this.context.binding ?? null,
      workerId: this.context.workerId ?? null,
      repo: this.context.binding ? this.repo() : null,
      task,
      workspaceId: workspace?.id ?? null,
      actor: this.context.caller.actor,
    });
  }

  /** A judge, or a worker outside its task's checkout: it inspects the bounded summary only. */
  private boundedReader(): boolean {
    const binding = this.context.binding ?? null;
    if (binding === null || binding.taskKey === null) return false;
    const task = this.store.readStoreTask(binding.taskKey);
    const workspace = this.store.readWorkspace();
    if (!task.ok || !task.data || !workspace.ok) return false;
    const lineage = this.lineage(task.data, workspace.data);
    return lineage.kind === "judge" || (lineage.kind === "worker" && lineage.sibling);
  }

  /**
   * A bound caller's request: its repository and task are the binding's, a
   * task-scoped action without a taskId addresses the binding's task, and a
   * judge or a worker outside its task's checkout runs only what lineage allows.
   */
  private boundRequest(
    family: OperationFamily,
    value: { action: string; taskId?: unknown },
  ): Result<unknown> {
    const binding = this.context.binding!;
    const action = `${family}.${value.action}`;
    const taskId = typeof value.taskId === "string" ? value.taskId : undefined;
    const refusal = bindingRefusal(binding, this.repo(), taskId);
    if (refusal) return failure(refusal.code, refusal.text);
    const task = this.store.readStoreTask(binding.taskKey!);
    if (!task.ok) return task;
    if (task.data) {
      const workspace = this.store.readWorkspace();
      if (!workspace.ok) return workspace;
      const refused = authorizeAction(this.lineage(task.data, workspace.data), action);
      if (refused) return refused;
    }
    return success(
      null,
      null,
      taskId === undefined && TASK_SCOPED_ACTIONS.has(action)
        ? { ...value, taskId: binding.taskKey }
        : value,
    );
  }

  private contextRootError(): Result<null> {
    return contextRootError(this.store, this.context);
  }

  /**
   * Omitted revisions default to the records read for this call; explicit values
   * stay CAS-enforced downstream. Call after loading task/workspace records.
   */
  private fillRevisions(
    input: { expectedRevision?: string; expectedWorkspaceRevision?: string | null },
    task?: { revision: string },
    workspace?: { revision: string } | null,
  ): void {
    if (input.expectedRevision === undefined && task) input.expectedRevision = task.revision;
    if (input.expectedWorkspaceRevision === undefined)
      input.expectedWorkspaceRevision = workspace ? workspace.revision : null;
  }

  /**
   * A revision the caller omitted is not a compare-and-swap request: when
   * another writer commits between this call's read and its locked commit,
   * re-run the whole operation — fresh read, policy, requirement and
   * candidate checks, then commit — so a re-check that now fails returns that
   * failure. Caller-supplied revisions stay strict CAS.
   */
  private retryOmittedRevisions<T>(request: unknown, run: () => Result<T>): Result<T> {
    return retryFilledRevisions(filledRevisions(request), run);
  }

  /**
   * A task-scoped request without a `taskId` applies to the implicit task of
   * this checkout's branch (D3). Recording actions create that task on first
   * use; reads and lifecycle actions only look it up. Helpers never create.
   */
  private implicitTask(family: OperationFamily, raw: unknown): Result<unknown> {
    // Flat tool inputs become the canonical request first (S17).
    const request = normalizeOperationInput(family, raw, this.context.caller.host);
    if (typeof request !== "object" || request === null || Array.isArray(request))
      return success(null, null, request);
    const value = request as { action?: unknown; taskId?: unknown };
    if (this.context.binding && typeof value.action === "string")
      return this.boundRequest(family, value as { action: string; taskId?: unknown });
    if (value.taskId !== undefined || typeof value.action !== "string")
      return success(null, null, request);
    const action = `${family}.${value.action}`;
    if (!TASK_SCOPED_ACTIONS.has(action)) return success(null, null, request);
    const root = this.contextRootError();
    if (!root.ok) return root;
    // A worker belongs to the task it was assigned on, whatever branch is
    // checked out now (#264): worker.cancel/report follow the named worker,
    // a helper's own calls follow its worker id.
    const addressed = WORKER_ADDRESSED_ACTIONS.has(action);
    // A missing or malformed id is invalid_input (from taskForWorker).
    const workerId: unknown = addressed
      ? (value as { workerId?: unknown }).workerId
      : (this.context.workerId ?? null);
    if (workerId !== null) {
      const owner = this.store.taskForWorker(workerId);
      if (!owner.ok) return owner;
      if (owner.data) return success(null, null, { ...request, taskId: owner.data });
      if (addressed)
        return failure(
          "not_found",
          `worker ${workerId as string} is on no open task; find its task with \`workit task status --all\`, then run \`${workerCommand("<task-id>", request)}\``,
        );
    }
    // A child session (`<lead>:<child>`) never creates a task: its host checks
    // for one only when taskId is absent, not when it came empty.
    const blankFromChild =
      inputNotes(request)?.blankTaskId === true && this.context.caller.actor.includes(":");
    const create =
      CREATING_ACTIONS.has(action) && (this.context.workerId ?? null) === null && !blankFromChild;
    const found = this.store.implicitTask({
      provenance: provenance(this.context),
      create,
      now: trustedNow(this.context),
    });
    if (!found.ok) return found;
    if (!found.data)
      return failure(
        "not_found",
        'no task for this branch yet; pass taskId, or record something first (`workit task start "<objective>"`, a note, a check) to create it',
      );
    return success(null, null, { ...request, taskId: found.data.task.id });
  }

  /** The task a finding or worker call names; an unknown one says how to reach the branch's own. */
  private addressedTask(taskId: string): Result<TaskRecord> {
    const task = this.store.readTask(taskId);
    return task.ok || task.error !== "task not found"
      ? task
      : { ...task, error: `${task.error}; leave taskId out to use this branch's task` };
  }

  private helperEntry(
    task: TaskRecord,
    requireSession = false,
    requireActive = false,
  ): Result<Entry<Worker>> {
    return helperEntry(task, this.context, requireSession, requireActive);
  }

  private helperTaskGuard(task: TaskRecord, allowRead = false): Result<null> {
    return helperTaskGuard(task, this.context, allowRead);
  }

  private activeWorkerBlocker(task: TaskRecord) {
    if (task.workers.some((entry) => workerBlocksTransition("close", entry.data.state)))
      return failure("recovery_required", "worker state requires reconciliation");
    return null;
  }

  task(request: unknown): Result<TaskSummary | TaskBrief | TaskListItem[] | TaskView> {
    const resolved = this.implicitTask("task", request);
    if (!resolved.ok) return resolved;
    const value = resolved.data;
    return this.retryOmittedRevisions(value, () => this.taskOnce(value));
  }

  private taskOnce(request: unknown): Result<TaskSummary | TaskBrief | TaskListItem[] | TaskView> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    const parsed = parseRequest("task", request);
    if (!parsed.ok) return parsed;
    const input = parsed.data;
    const bounded = this.boundedReader();
    if (this.context.readOnlyChild || bounded) {
      if (input.action !== "inspect")
        return failure("permission_denied", "child sessions can only inspect the task summary");
      const task = this.store.readTask(input.taskId);
      if (!task.ok) return task;
      // From another checkout, the task is evaluated against its own checkout's workspace.
      const owner = bounded ? this.store.taskWorkspace(task.data) : null;
      if (owner && !owner.ok) return owner;
      const summary = this.summary(task.data, owner?.data ?? undefined);
      return summary.ok ? { ...summary, data: boundTaskSummary(summary.data) } : summary;
    }
    if ((this.context.workerId ?? null) !== null) {
      if (input.action !== "inspect" && input.action !== "list")
        return failure("permission_denied", "helpers cannot control task lifecycle or scope");
    }
    switch (input.action) {
      case "start": {
        if (input.expectedWorkspaceRevision === undefined) {
          const workspace = this.store.readWorkspace();
          if (!workspace.ok) return workspace;
          input.expectedWorkspaceRevision = workspace.data?.revision ?? null;
        }
        const created = this.store.create({
          intent: input.intent,
          provenance: provenance(this.context),
          expectedWorkspaceRevision: input.expectedWorkspaceRevision,
          now: trustedNow(this.context),
        });
        if (!created.ok) return created;
        return this.summary(created.data);
      }
      case "list": {
        const listed = this.store.listTasks();
        if (!listed.ok) return listed;
        const status = input.status ?? "open";
        const limit = input.limit ?? 20;
        const query = input.query?.toLowerCase().split(/\s+/);
        const selected = listed.data
          .filter((task) =>
            status === "all"
              ? true
              : status === "closed"
                ? task.status === "closed"
                : task.status !== "closed",
          )
          .filter(
            (task) =>
              !query ||
              query.every((term: string) =>
                JSON.stringify({
                  id: task.id,
                  workspaceId: task.workspaceId,
                  origin: task.origin,
                  createdAt: task.createdAt,
                  updatedAt: task.updatedAt,
                  source: task.intent.provenance,
                  objective: task.intent.data.objective,
                  progress: task.progress,
                  decisions: task.decisions.map(({ data }) => data),
                })
                  .toLowerCase()
                  .includes(term),
              ),
          )
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, limit);
        if (selected.length === 0) return success(null, null, []);
        const workspace = this.store.readWorkspace();
        if (!workspace.ok) return workspace;
        if (!workspace.data) return failure("not_found", "workspace not found");
        const tasks = selected.map((task): TaskListItem => ({
          id: task.id,
          revision: task.revision,
          workspaceRevision: workspace.data!.revision,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          runtime: task.runtime ?? null,
          objective: task.intent.data.objective,
          status: task.status,
          closure: task.closure,
          progress: task.progress,
          source: {
            host: task.intent.provenance.host,
            kind: task.intent.provenance.kind,
          },
        }));
        return success(null, null, tasks);
      }
      case "inspect": {
        const task = this.store.readTask(input.taskId);
        if (!task.ok) return task;
        const helper = this.helperTaskGuard(task.data, true);
        if (!helper.ok) return helper;
        if ((input.view ?? "summary") === "summary") return this.summary(task.data);
        return this.view(task.data);
      }
      case "pause":
        return this.transition(input, "paused");
      case "resume":
        return this.transition(input, "active");
      case "progress":
        return this.progress(input);
      case "revise":
        return this.revise(input);
      case "close":
        return this.close(input);
      default:
        return failure("invalid_transition", `task action ${input.action} is not implemented`);
    }
  }

  /**
   * Record a check the CLI itself ran and observed (`workit check`, design
   * §2.1 S9). Host-only, like observeDecision: the caller must be the workit
   * CLI, never a helper. The entry is `host_observed` by `workit_cli`, keyed to the
   * worktree tree in the observation, and the task lists the observation
   * path as critical so an older reader fails closed instead of dropping it.
   * Outside git (no tree key) it is bound to the current candidate instead.
   */
  observeCheck(request: ObserveCheckRequest): Result<Entry<Evidence>> {
    return this.retryOmittedRevisions(request, () => this.observeCheckOnce(request));
  }

  private observeCheckOnce(request: ObserveCheckRequest): Result<Entry<Evidence>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    if (this.context.caller.host !== "workit_cli" || (this.context.workerId ?? null) !== null)
      return failure("permission_denied", "only the workit CLI records observed checks");
    const observation = checkObservationSchema.safeParse(request?.observation);
    if (!observation.success)
      return failure("invalid_input", "check observation is invalid", {
        fields: observation.error.issues.map((issue) => ({
          path: issue.path.join("."),
          reason: issue.message,
        })),
      });
    const task = this.store.readTask(request.taskId);
    if (!task.ok) return task;
    if (task.data.status === "closed")
      return failure("invalid_transition", "closed task cannot record evidence");
    const observed: CheckObservation = observation.data;
    let candidate: Candidate | null = null;
    if (observed.tree === null) {
      const captured = captureCandidate(
        this.store.root,
        task.data.intent.data.scope,
        environment(),
      );
      if (!captured.ok) return captured;
      candidate = captured.data;
    }
    const label = observed.name ?? observed.argv.join(" ");
    const data: Evidence = {
      kind: "check",
      claim: `workit check ${label}`.slice(0, 500),
      requirementIds: [],
      ...(candidate ? { beforeCandidateId: candidate.id, candidateId: candidate.id } : {}),
      result: observed.exitCode === 0 ? "passed" : "failed",
      summary: `${observed.configured ? "configured" : "ad-hoc"} check exited ${observed.exitCode}${observed.timedOut ? " (timed out)" : ""} in ${observed.durationMs} ms`,
      refs: [],
      exitCode: observed.exitCode,
      reviewContext: null,
      observation: observed,
    };
    const changed = this.store.mutateTask(
      task.data.id,
      request.expectedRevision ?? task.data.revision,
      (current, mutation) => {
        const candidates =
          candidate === null || current.candidates.some((item) => item.id === candidate.id)
            ? current.candidates
            : [...current.candidates, candidate];
        const critical = [...new Set([...(current.critical ?? []), CHECK_OBSERVATION_PATH])];
        return success(mutation.revision, null, {
          ...current,
          critical,
          candidates,
          evidence: [
            ...current.evidence,
            {
              id: newId(),
              recordedAt: mutation.now,
              provenance: provenance(this.context, "host_observed"),
              data,
            },
          ],
        });
      },
      trustedNow(this.context),
    );
    if (!changed.ok) return changed;
    return success(changed.data.revision, null, changed.data.evidence.at(-1)!);
  }

  decision(request: unknown): Result<Entry<Decision>> {
    const resolved = this.implicitTask("decision", request);
    return resolved.ok ? this.recordDecision(resolved.data) : resolved;
  }

  /**
   * Commit a task mutation whose update re-validates everything it depends on
   * under the lock: a CAS loss on an engine-filled revision re-reads the
   * record, repeats `recheck` against it and retries the commit.
   */
  private commitTask(
    taskId: string,
    expected: string,
    filled: boolean,
    recheck: (fresh: TaskRecord) => Result<unknown>,
    update: Parameters<TaskStore["mutateTask"]>[2],
  ): Result<TaskRecord> {
    let revision = expected;
    let first = true;
    return retryFilledRevisions({ task: filled, workspace: false }, () => {
      if (!first) {
        const fresh = this.store.readTask(taskId);
        if (!fresh.ok) return fresh;
        const checked = recheck(fresh.data);
        if (!checked.ok) return checked;
        revision = fresh.data.revision;
      }
      first = false;
      return this.store.mutateTask(taskId, revision, update, trustedNow(this.context));
    });
  }

  /**
   * A decision is a durable, agent-asserted record (D2, D18). It never authorizes
   * an external effect, so no host attestation is minted or checked.
   */
  private recordDecision(request: unknown): Result<Entry<Decision>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    const parsed = parseRequest("decision", request);
    if (!parsed.ok) return parsed;
    const input = parsed.data;
    const stated = input.action === "record" && input.response === "stated";
    if (stated && !input.binding?.statedChoice)
      return failure("invalid_input", "stated choices require binding.statedChoice");
    const task = this.store.readTask(input.taskId);
    if (!task.ok) return task;
    if ((this.context.workerId ?? null) !== null)
      return failure("permission_denied", "helpers cannot record or revoke decisions");
    const filled = input.expectedRevision === undefined;
    this.fillRevisions(input, task.data);
    if (input.action === "record") {
      if (task.data.status === "closed")
        return failure("invalid_transition", "closed task cannot record a decision");
      const workspace = this.store.readWorkspace();
      if (!workspace.ok) return workspace;
      if (!workspace.data) return failure("not_found", "workspace not found");
      // Flat inputs omit the binding ids: a decision binds to where it is recorded.
      const binding = {
        ...input.binding,
        taskId: input.binding.taskId ?? task.data.id,
        workspaceId: input.binding.workspaceId ?? workspace.data.id,
      } as Decision["binding"];
      if (binding.taskId !== task.data.id || binding.workspaceId !== workspace.data.id)
        return failure("invalid_input", "decision task or workspace binding is invalid");
      const content = verifyDecisionContentAtRoot(this.store.root, binding);
      if (!content.ok) return content;
      const base = {
        purpose: input.purpose,
        binding,
        response: input.response,
        requirementIds: [],
        revoked: null,
      } satisfies Omit<Decision, "digest">;
      const data: Decision = { ...base, digest: decisionDigest(base) };
      const changed = this.commitTask(
        task.data.id,
        input.expectedRevision,
        filled,
        (fresh) =>
          fresh.status === "closed"
            ? failure("invalid_transition", "closed task cannot record a decision")
            : success(null, null, null),
        (current, mutation) => {
          if (current.status === "closed")
            return failure("invalid_transition", "closed task cannot record a decision");
          const entry: Entry<Decision> = {
            id: newId(),
            recordedAt: mutation.now,
            provenance: provenance(this.context, "agent_reported"),
            data,
          };
          return success(mutation.revision, null, {
            ...current,
            decisions: [...current.decisions, entry],
          });
        },
      );
      if (!changed.ok) return changed;
      return success(changed.data.revision, null, changed.data.decisions.at(-1)!);
    }
    const decision = task.data.decisions.find((entry) => entry.id === input.decisionId);
    if (!decision) return failure("not_found", "decision not found");
    if (!input.reason.trim())
      return failure("invalid_input", "decision revocation requires a reason");
    if (decision.data.revoked) return failure("invalid_transition", "decision is already revoked");
    const changed = this.commitTask(
      task.data.id,
      input.expectedRevision,
      filled,
      () => success(null, null, null),
      (current, mutation) => {
        const entry = current.decisions.find((candidate) => candidate.id === input.decisionId);
        if (!entry) return failure("not_found", "decision not found");
        if (entry.data.revoked) return failure("invalid_transition", "decision is already revoked");
        const data = {
          ...entry.data,
          revoked: { at: mutation.now, reason: input.reason },
        };
        const updated = { ...entry, data };
        return success(mutation.revision, null, {
          ...current,
          decisions: current.decisions.map((candidate) =>
            candidate.id === input.decisionId ? updated : candidate,
          ),
        });
      },
    );
    if (!changed.ok) return changed;
    const entry = changed.data.decisions.find((candidate) => candidate.id === input.decisionId);
    return entry
      ? success(changed.data.revision, null, entry)
      : failure("recovery_required", "decision disappeared");
  }

  finding(request: unknown): Result<Entry<Finding>> {
    const resolved = this.implicitTask("finding", request);
    if (!resolved.ok) return resolved;
    const value = resolved.data;
    return withInputNotes(
      value,
      this.retryOmittedRevisions(value, () => this.findingOnce(value)),
    );
  }

  private findingOnce(request: unknown): Result<Entry<Finding>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    const parsed = parseRequest("finding", request);
    if (!parsed.ok) return parsed;
    const input = parsed.data;
    const task = this.addressedTask(input.taskId);
    if (!task.ok) return task;
    if (task.data.status === "closed")
      return failure("invalid_transition", "closed task cannot mutate findings");
    this.fillRevisions(input, task.data);
    const helper =
      (this.context.workerId ?? null) === null ? null : this.helperEntry(task.data, true, true);
    if (helper && !helper.ok) return helper;
    if (input.action === "record") {
      if (helper?.ok) {
        const assignment = helper.data.data.assignment;
        if (
          !bindingCovers(assignment.scope, input.scope) ||
          !bindingCovers(task.data.intent.data.scope, input.scope) ||
          !refsWithinScope(input.refs, assignment.scope) ||
          !refsWithinScope(input.refs, task.data.intent.data.scope)
        )
          return failure(
            "permission_denied",
            `finding is outside the worker assignment: its paths are ${assignment.scope.paths.join(", ")}`,
          );
      }
      const changed = this.store.mutateTask(
        task.data.id,
        input.expectedRevision,
        (current, mutation) => {
          const entry: Entry<Finding> = {
            id: newId(),
            recordedAt: mutation.now,
            provenance: provenance(this.context, "agent_reported"),
            data: {
              claim: input.claim,
              consequence: input.consequence,
              scope: input.scope,
              candidateId: null,
              refs: input.refs,
              disposition: "open",
              resolution: null,
            },
          };
          return success(mutation.revision, null, {
            ...current,
            findings: [...current.findings, entry],
          });
        },
        trustedNow(this.context),
      );
      if (!changed.ok) return changed;
      return success(changed.data.revision, null, changed.data.findings.at(-1)!);
    }
    const findingRef = resolveIdRef(
      "finding",
      input.findingId,
      task.data.findings.map((entry) => entry.id),
    );
    if (!findingRef.ok) {
      if (findingRef.code !== "not_found") return findingRef;
      const open = task.data.findings
        .filter(
          (entry) =>
            entry.data.disposition === "open" &&
            (!helper?.ok || entry.provenance.workerId === helper.data.id),
        )
        .map((entry) => entry.id);
      return {
        ...findingRef,
        error: `${findingRef.error} on task ${task.data.id}; ${open.length ? `its open findings: ${open.join(", ")}` : "it has no open finding you can resolve"}`,
      };
    }
    input.findingId = findingRef.data;
    const finding = task.data.findings.find((entry) => entry.id === input.findingId);
    if (!finding) return failure("not_found", "finding not found");
    if (!input.reason.trim())
      return failure("invalid_input", "finding resolution requires a reason");
    const helperId = helper?.ok ? helper.data.id : null;
    if (helperId !== null) {
      // #317/#319: a helper closes the finding it recorded; anyone else's
      // finding, a deferral or a reopen is the lead's.
      if (finding.provenance.workerId !== helperId)
        return failure(
          "permission_denied",
          "helpers resolve only the findings they recorded; the lead resolves this one",
        );
      if (finding.data.leadOwned)
        return failure(
          "permission_denied",
          "the lead now owns this finding (it reopened, dismissed or deferred it); report it to the lead",
        );
      if (finding.data.disposition !== "open")
        return failure(
          "permission_denied",
          `finding is already ${finding.data.disposition}; a helper resolves only its open findings`,
        );
      if (input.disposition !== "fixed" && input.disposition !== "dismissed")
        return failure(
          "permission_denied",
          "helpers resolve their own findings as fixed or dismissed; deferring or reopening is the lead's",
        );
    }
    if (
      helperId === null &&
      (input.disposition === "dismissed" || input.disposition === "deferred") &&
      !this.leadOrRecorder(finding)
    )
      return failure(
        "permission_denied",
        `a child session does not ${input.disposition === "dismissed" ? "dismiss" : "defer"} a finding it did not record: report why, and the lead resolves it`,
      );
    const decisionIds = fullIds(
      "decision",
      input.decisionIds,
      task.data.decisions.map((entry) => entry.id),
    );
    if (!decisionIds.ok) return decisionIds;
    const unknown = decisionIds.data.filter(
      (ref) => !task.data.decisions.some((entry) => entry.id === ref),
    );
    if (unknown.length)
      return failure(
        "invalid_input",
        `finding resolution references an unknown decision: ${unknown.join(", ")}`,
      );
    const evidenceIds: string[] = [];
    let mergedPr: MergedPrProof | undefined;
    if (input.disposition === "fixed") {
      const prProof = mergedPrProofForFinding(
        this.store.root,
        finding,
        input.pr !== undefined ? { pr: input.pr } : {},
      );
      if (prProof) {
        mergedPr = prProof;
      } else if (input.pr !== undefined) {
        return failure(
          "permission_denied",
          `PR #${input.pr} is not recorded as merged after this finding or is not linked to it: merge the PR first, or run \`workit check <name>\` on the fixed tree`,
        );
      } else {
        const check = this.passingCheck(task.data, finding, input.reason);
        if (!check.ok) return check;
        evidenceIds.push(check.data);
      }
    }
    const changed = this.store.mutateTask(
      task.data.id,
      input.expectedRevision,
      (current, mutation) => {
        const existing = current.findings.find((entry) => entry.id === input.findingId);
        if (!existing) return failure("not_found", "finding not found");
        // A lead resolve of a helper's finding takes it over for good: the
        // helper cannot resolve it again after a lead reopen or judgment.
        const owner =
          helperId === null && existing.provenance.workerId !== null
            ? { leadOwned: true as const }
            : {};
        const data =
          input.disposition === "open"
            ? { ...existing.data, ...owner, disposition: "open" as const, resolution: null }
            : {
                ...existing.data,
                ...owner,
                disposition: input.disposition,
                resolution: {
                  reason: input.reason,
                  evidenceIds,
                  decisionIds: decisionIds.data,
                  ...(mergedPr ? { mergedPr } : {}),
                },
              };
        const updated = { ...existing, data };
        return success(mutation.revision, null, {
          ...current,
          findings: current.findings.map((entry) =>
            entry.id === input.findingId ? updated : entry,
          ),
        });
      },
      trustedNow(this.context),
    );
    if (!changed.ok) return changed;
    const entry = changed.data.findings.find((candidate) => candidate.id === input.findingId);
    return entry
      ? success(changed.data.revision, null, entry)
      : failure("recovery_required", "finding disappeared");
  }

  /** The caller is a lead, or the child session (`<lead>:<child>`) that recorded `finding`. */
  private leadOrRecorder(finding: Entry<Finding>): boolean {
    const { actor } = this.context.caller;
    if (!actor.includes(":")) return true;
    const session = finding.provenance.session;
    // A host's own tools record a bound child under its bare id.
    return (
      session?.kind === "host" && (session.handle === actor || actor.endsWith(`:${session.handle}`))
    );
  }

  /** The newest check that passed after `finding` was recorded and still holds on this tree. */
  private passingCheck(
    task: TaskRecord,
    finding: Entry<Finding>,
    reasonText: string,
  ): Result<string> {
    const current = captureCandidate(this.store.root, task.intent.data.scope, environment());
    if (!current.ok) return current;
    const statuses = evaluateEvidence(task, current.data, treeFreshness(this.store.root));
    let stale: string | null = null;
    for (let index = task.evidence.length - 1; index >= 0; index -= 1) {
      const entry = task.evidence[index];
      if (
        statuses[index].status !== "passed" ||
        (entry.data.kind !== "check" && entry.data.kind !== "review") ||
        entry.recordedAt < finding.recordedAt
      )
        continue;
      const checkHead = entry.data.observation?.head ?? current.data.head;
      const older = staleCheckReason(this.store.root, finding, checkHead, reasonText);
      if (!older) return success(null, null, entry.id);
      stale ??= older;
    }
    return failure(
      "permission_denied",
      stale ??
        "a fixed finding needs a check that passed after it was recorded and is current on this tree: run `workit check <name>`, then resolve it again",
    );
  }

  worker(request: unknown): Result<Entry<Worker>> {
    const resolved = this.implicitTask("worker", request);
    if (!resolved.ok) return resolved;
    const value = resolved.data;
    const result = withInputNotes(
      value,
      this.retryOmittedRevisions(value, () => this.workerOnce(value)),
    );
    // A cancel/report whose task was resolved from the worker id names the
    // exact command for that task (every host and the CLI see the same text).
    const { action, taskId } = (value ?? {}) as { action?: unknown; taskId?: unknown };
    return result.ok ||
      // The refusal already names the corrected call; the command repeats the refused one.
      result.details.guidance !== undefined ||
      this.context.binding ||
      (request as { taskId?: unknown } | null)?.taskId !== undefined ||
      typeof taskId !== "string" ||
      !WORKER_ADDRESSED_ACTIONS.has(`worker.${String(action)}`)
      ? result
      : {
          ...result,
          error: `${result.error}; run \`${workerCommand(taskId, value, this.store.root)}\``,
        };
  }

  private workerOnce(request: unknown): Result<Entry<Worker>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    const parsed = parseRequest("worker", request);
    if (!parsed.ok) return parsed;
    const input = parsed.data;
    const task = this.addressedTask(input.taskId);
    if (!task.ok) return task;
    const workspace = this.store.readWorkspace();
    if (!workspace.ok) return workspace;
    const lineage = this.lineage(task.data, workspace.data);
    // A bound worker reports from any checkout of its repository, which may have no workspace.
    const sibling = (lineage.kind === "worker" || lineage.kind === "judge") && lineage.sibling;
    if (!workspace.data && !sibling) return failure("not_found", "workspace not found");
    this.fillRevisions(input, task.data, workspace.data);
    const helperId = this.context.workerId ?? null;
    if (input.action === "report" && lineage.kind === "judge")
      return this.judgeReport(task.data, input, lineage);
    if (input.action === "assign") {
      if (helperId !== null) return failure("permission_denied", "helpers cannot assign workers");
      if (task.data.status !== "active")
        return failure("invalid_transition", "paused or closed tasks cannot assign workers");
      const gap = scopeGap(task.data.intent.data.scope, input.assignment.scope);
      if (gap) {
        // #647: name the one path that does not fit and the lead globs it was checked against.
        const leadScope = task.data.intent.data.scope;
        const lead = leadScope.paths.join(", ") || "(none)";
        const reason =
          gap.exclusion === null
            ? `${gap.path} is not inside lead paths ${lead}`
            : `${gap.path} reaches lead exclusion ${gap.exclusion}; add ${gap.exclusion} to the worker exclusions`;
        const excluded = leadScope.exclusions.length
          ? `; lead exclusions are ${leadScope.exclusions.join(", ")}`
          : "";
        return failure("permission_denied", `worker assignment is outside task scope: ${reason}`, {
          fields: [
            { path: "assignment.scope", reason },
            { path: "task.intent.scope", reason: `lead paths are ${lead}${excluded}` },
          ],
        });
      }
      if (
        input.assignment.decisionIds.some(
          (id: string) => !task.data.decisions.some((entry) => entry.id === id),
        )
      )
        return failure("invalid_input", "worker assignment references an unknown decision");
      const assignment = { ...input.assignment, requirementIds: [], candidateId: null };
      const workerId = newId();
      const changed = this.store.mutateTaskAndWorkspace({
        taskId: task.data.id,
        expectedRevision: input.expectedRevision,
        expectedWorkspaceRevision: input.expectedWorkspaceRevision,
        now: trustedNow(this.context),
        workspace: (current, mutation) => success(mutation.revision, mutation.revision, current),
        task: (current, mutation) => {
          const entry: Entry<Worker> = {
            id: workerId,
            recordedAt: mutation.now,
            provenance: provenance(this.context, "agent_reported"),
            data: { assignment, state: "assigned", session: null, report: null },
          };
          return success(mutation.revision, null, {
            ...current,
            workers: [...current.workers, entry],
          });
        },
      });
      if (!changed.ok) return changed;
      return success(
        changed.data.task.revision,
        changed.data.workspace.revision,
        changed.data.task.workers.at(-1)!,
      );
    }

    // A helper may only address itself: resolving against its own id alone keeps
    // another worker's id out of any ambiguity error.
    const workerRef = resolveIdRef(
      "worker",
      input.workerId,
      helperId === null ? task.data.workers.map((candidate) => candidate.id) : [helperId],
    );
    if (!workerRef.ok)
      return helperId === null
        ? workerRef
        : input.action === "report"
          ? (authorizeReport(lineage, { taskId: task.data.id, workerId: input.workerId }) ??
            failure("permission_denied", ONLY_OWN_REPORT))
          : failure("permission_denied", NO_HELPER_CONTROL);
    input.workerId = workerRef.data;
    const entry = task.data.workers.find((candidate) => candidate.id === input.workerId);
    if (!entry) return failure("not_found", "worker not found");
    if (input.action === "report") {
      const refused = authorizeReport(lineage, { taskId: task.data.id, workerId: input.workerId });
      if (refused) return refused;
      const helper = this.helperEntry(task.data, true, true);
      if (!helper.ok) return helper;
      const ownFindings = task.data.findings
        .filter((candidate) => candidate.provenance.workerId === helperId)
        .map((candidate) => candidate.id);
      const reported = fullIds("finding", input.report.findingIds, ownFindings);
      if (!reported.ok) return reported;
      const unknown = reported.data.filter((ref) => !ownFindings.includes(ref));
      if (unknown.length) return unknownReportFindings(input, unknown);
      const findings = task.data.findings.filter((candidate) =>
        reported.data.includes(candidate.id),
      );
      if (
        findings.some(
          (candidate) =>
            !refsWithinScope(candidate.data.refs, helper.data.data.assignment.scope) ||
            !refsWithinScope(candidate.data.refs, task.data.intent.data.scope),
        )
      )
        return failure("permission_denied", "worker report is outside the worker assignment");
      const recorded: WorkerReport = {
        ...input.report,
        findingIds: reported.data,
        evidenceIds: [],
      };
      const report = (current: TaskRecord, mutation: { revision: string; now: Utc }) =>
        success(mutation.revision, null, {
          ...current,
          workers: current.workers.map((candidate) =>
            candidate.id === input.workerId
              ? {
                  ...candidate,
                  recordedAt: mutation.now,
                  data: { ...candidate.data, report: recorded },
                }
              : candidate,
          ),
        });
      if (sibling) return this.siblingReport(task.data.id, input, report);
      const changed = this.store.mutateTaskAndWorkspace({
        taskId: task.data.id,
        expectedRevision: input.expectedRevision,
        expectedWorkspaceRevision: input.expectedWorkspaceRevision,
        now: trustedNow(this.context),
        workspace: (current, mutation) => success(mutation.revision, mutation.revision, current),
        task: report,
      });
      if (!changed.ok) return changed;
      const updated = changed.data.task.workers.find(
        (candidate) => candidate.id === input.workerId,
      );
      return updated
        ? success(changed.data.task.revision, changed.data.workspace.revision, updated)
        : failure("recovery_required", "worker disappeared during report");
    }

    if (helperId !== null) return failure("permission_denied", NO_HELPER_CONTROL);
    if (!workspace.data) return failure("not_found", "workspace not found");
    if (task.data.status === "closed")
      return failure("invalid_transition", "closed task cannot cancel workers");
    if (entry.data.state === "stopped") {
      // Idempotent cancel: repeating a settled stop succeeds with the
      // current entry instead of failing the retry.
      const stopped = task.data.workers.find((candidate) => candidate.id === input.workerId)!;
      return success(task.data.revision, workspace.data.revision, stopped);
    }
    // Lead-attested cancel is terminal for every live or unknown state: the lead
    // saw the run end (or chose to abandon it), so no host observation is awaited. A later live-child
    // sighting against a stopped worker is a new anomaly for the host to
    // flag, not a reason to strand the worker short of stopped.
    const changed = this.store.mutateTaskAndWorkspace({
      taskId: task.data.id,
      expectedRevision: input.expectedRevision,
      expectedWorkspaceRevision: input.expectedWorkspaceRevision,
      now: trustedNow(this.context),
      workspace: (current, mutation) => success(mutation.revision, mutation.revision, current),
      task: (current, mutation) =>
        success(mutation.revision, null, {
          ...current,
          workers: current.workers.map((candidate) =>
            candidate.id === input.workerId
              ? {
                  ...candidate,
                  recordedAt: mutation.now,
                  data: { ...candidate.data, state: "stopped" as const },
                }
              : candidate,
          ),
        }),
    });
    if (!changed.ok) return changed;
    return success(
      changed.data.task.revision,
      changed.data.workspace.revision,
      changed.data.task.workers.find((candidate) => candidate.id === input.workerId)!,
    );
  }

  /**
   * A bound worker's report from another checkout of its repository: the
   * task alone changes, since that checkout's workspace is not the task's.
   */
  private siblingReport(
    taskId: string,
    input: { workerId: string; expectedRevision?: string },
    update: TaskMutation,
  ): Result<Entry<Worker>> {
    const changed = this.store.mutateTask(
      taskId,
      input.expectedRevision!,
      update,
      trustedNow(this.context),
    );
    if (!changed.ok) return changed;
    const updated = changed.data.workers.find((candidate) => candidate.id === input.workerId);
    return updated
      ? success(changed.data.revision, null, updated)
      : failure("recovery_required", "worker disappeared during report");
  }

  /**
   * A judge's report (lineage.ts): recorded on the lead's task under the
   * judge's own worker id as a stopped reviewer, citing only the findings its
   * own session recorded. A repeat report replaces the last.
   */
  private judgeReport(
    task: TaskRecord,
    input: { workerId: string; expectedRevision?: string; report: ReportInput },
    lineage: Extract<Lineage, { kind: "judge" }>,
  ): Result<Entry<Worker>> {
    const refused = authorizeReport(lineage, { taskId: task.id, workerId: input.workerId });
    if (refused) return refused;
    if (task.status === "closed") return failure("permission_denied", "worker is not active");
    const own = (entry: Entry<unknown>) =>
      entry.provenance.workerId === null && sameSession(entry.provenance.session, this.context);
    const existing = task.workers.find((entry) => entry.id === lineage.workerId);
    if (existing && !sameSession(existing.data.session, this.context))
      return failure("permission_denied", "worker session does not match the caller");
    const ownIds = task.findings.filter(own).map((entry) => entry.id);
    const findingIds = fullIds("finding", input.report.findingIds, ownIds);
    if (!findingIds.ok) return findingIds;
    const unknown = findingIds.data.filter((ref) => !ownIds.includes(ref));
    if (unknown.length) return unknownReportFindings(input, unknown);
    const report: WorkerReport = { ...input.report, findingIds: findingIds.data, evidenceIds: [] };
    const host = this.context.caller.host;
    const update: TaskMutation = (current, mutation) => {
      const currentExisting = current.workers.find(
        (candidate) => candidate.id === lineage.workerId,
      );
      const entry: Entry<Worker> = {
        id: lineage.workerId,
        recordedAt: mutation.now,
        provenance: provenance(this.context, "agent_reported"),
        data: {
          assignment: {
            role: "reviewer",
            objective: "independent review of the lead's task",
            scope: current.intent.data.scope,
            decisionIds: [],
            requirementIds: [],
            candidateId: null,
            stoppingCondition: "report the verdict",
          },
          state: "stopped",
          session: { kind: "host", host, handle: this.context.caller.actor },
          ...(lineage.binding.lead === null
            ? {}
            : { coordinator: { kind: "host" as const, host, handle: lineage.binding.lead } }),
          report,
          binding: currentExisting?.data.binding ?? lineage.binding,
        },
      };
      return success(mutation.revision, null, {
        ...current,
        workers: currentExisting
          ? current.workers.map((candidate) => (candidate.id === entry.id ? entry : candidate))
          : [...current.workers, entry],
      });
    };
    return this.siblingReport(task.id, input, update);
  }

  /**
   * Persist a host-attested binding on an existing worker row, enforcing all
   * lineage invariants: a judge is never bound as an implementer's worker, a
   * lead is never bound as its own worker, and a binding's role, repository
   * and task must match the worker's assignment.
   */
  bindWorker(
    taskId: string,
    workerId: string,
    binding: WorkerBinding,
    options?: { scopeDescription?: string },
  ): Result<Entry<Worker>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    if (this.isDelegatedCaller())
      return failure("permission_denied", "helpers cannot bind workers");
    const parsed = workerBindingSchema.safeParse(binding);
    if (!parsed.success)
      return failure(
        "invalid_input",
        `worker binding is invalid: ${parsed.error.issues[0]?.message}`,
      );
    const validBinding = parsed.data;
    if (validBinding.workerId !== workerId)
      return failure("invalid_input", "worker binding workerId must match workerId");
    const repo = this.repo();
    const refusal = bindingRefusal(validBinding, repo, taskId);
    if (refusal) return failure(refusal.code, refusal.text);
    return retryFilledRevisions({ task: true, workspace: false }, () => {
      const task = this.store.readTask(taskId);
      if (!task.ok) return task;
      if (task.data.status === "closed")
        return failure("invalid_transition", "closed task cannot bind workers");
      const entry = task.data.workers.find((candidate) => candidate.id === workerId);
      if (!entry) return failure("not_found", "worker not found");
      if (isRegisteredJudge(entry))
        return failure(
          "permission_denied",
          `worker ${workerId} is a registered judge on task ${taskId} and cannot be bound as a worker`,
        );
      if (validBinding.role !== entry.data.assignment.role)
        return failure(
          "permission_denied",
          `worker binding role ${validBinding.role} does not match worker ${workerId} assignment role ${entry.data.assignment.role}`,
        );
      const lead = validBinding.lead;
      const coordinator = hostHandleOf(entry.data.coordinator);
      if (lead !== null && coordinator !== null && coordinator !== lead)
        return failure(
          "permission_denied",
          "worker binding lead does not match worker coordinator",
        );
      const workerHandle = hostHandleOf(entry.data.session);
      if (
        workerHandle !== null &&
        ((lead !== null && workerHandle === lead) ||
          (coordinator !== null && workerHandle === coordinator) ||
          (entry.data.session?.kind === "host" &&
            sameHostRef(task.data.intent.provenance.session, entry.data.session)))
      )
        return failure("permission_denied", "lead session cannot be bound as its own worker");
      if (workerHandle !== null) {
        const judgeCollision = task.data.workers.some((candidate) => {
          if (candidate.id === workerId || !isRegisteredJudge(candidate)) return false;
          const judgeHandle = hostHandleOf(candidate.data.session);
          return (
            judgeHandle !== null &&
            sameChildAsJudge(workerHandle, judgeHandle, [
              lead,
              coordinator,
              candidate.data.binding?.lead,
              hostHandleOf(candidate.data.coordinator),
              hostHandleOf(task.data.intent.provenance.session),
            ])
          );
        });
        if (judgeCollision)
          return failure(
            "permission_denied",
            `session ${workerHandle} is a judge on task ${taskId} and cannot be bound as a worker`,
          );
      }
      if (entry.data.binding && !sameValue(entry.data.binding, validBinding))
        return failure("permission_denied", `worker ${workerId} already has a different binding`);
      const workspace = this.store.readWorkspace();
      if (!workspace.ok) return workspace;
      const lineage = resolveChild({
        binding: validBinding,
        workerId,
        repo,
        task: task.data,
        workspaceId: workspace.data?.id ?? null,
        actor: workerHandle ?? this.context.caller.actor,
      });
      if (lineage.kind !== "worker")
        return failure(
          "permission_denied",
          lineage.kind === "refused" ? lineage.text : "worker binding failed lineage validation",
        );
      const nextScope =
        options?.scopeDescription !== undefined &&
        options.scopeDescription !== entry.data.assignment.scope.description
          ? { ...entry.data.assignment.scope, description: options.scopeDescription }
          : entry.data.assignment.scope;
      if (sameValue(entry.data.binding, validBinding) && nextScope === entry.data.assignment.scope)
        return success(task.data.revision, null, entry);
      const now = trustedNow(this.context);
      const changed = this.store.mutateTask(
        task.data.id,
        task.data.revision,
        (current, mutation) =>
          success(mutation.revision, null, {
            ...current,
            workers: current.workers.map((candidate) =>
              candidate.id === workerId
                ? {
                    ...candidate,
                    data: {
                      ...candidate.data,
                      assignment:
                        nextScope === entry.data.assignment.scope
                          ? candidate.data.assignment
                          : { ...candidate.data.assignment, scope: nextScope },
                      binding: validBinding,
                    },
                  }
                : candidate,
            ),
          }),
        now,
      );
      if (!changed.ok) return changed;
      const updated = changed.data.workers.find((candidate) => candidate.id === workerId);
      return updated
        ? success(changed.data.revision, null, updated)
        : failure("recovery_required", "worker disappeared during binding");
    });
  }

  /**
   * Register a judge on an active task as a stopped reviewer row with a
   * persisted binding, enforcing all lineage invariants: a lead never judges
   * its own work and a judge never collides with an assigned worker.
   * Idempotent when this judge session already holds a bound judge row on the
   * task (including after it has reported).
   */
  registerJudge(
    taskId: string,
    binding: WorkerBinding,
    session?: HostSession,
  ): Result<Entry<Worker>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    if (this.isDelegatedCaller())
      return failure("permission_denied", "helpers cannot register judges");
    const parsed = workerBindingSchema.safeParse(binding);
    if (!parsed.success)
      return failure(
        "invalid_input",
        `judge binding is invalid: ${parsed.error.issues[0]?.message}`,
      );
    const validBinding = parsed.data;
    if (validBinding.role !== "reviewer")
      return failure("permission_denied", "only a reviewer binding can be registered as a judge");
    if (!uuidSchema.safeParse(validBinding.workerId).success)
      return failure("invalid_input", "judge binding requires a UUID workerId");
    const repo = this.repo();
    const refusal = bindingRefusal(validBinding, repo, taskId);
    if (refusal) return failure(refusal.code, refusal.text);
    const host = this.context.caller.host;
    const judgeSession: HostSession = session ?? {
      kind: "host",
      host,
      handle: this.context.caller.actor,
    };
    if (judgeSession.kind !== "host" || !judgeSession.handle.trim())
      return failure("invalid_input", "judge session must be a host session");
    if (validBinding.lead !== null && judgeSession.handle === validBinding.lead)
      return failure(
        "permission_denied",
        `session ${judgeSession.handle} is the lead of task ${taskId}, so it cannot judge its own work: spawn a reviewer or verifier subagent (workit-verifier, workit-reviewer) to judge and report`,
      );
    return retryFilledRevisions({ task: true, workspace: false }, () => {
      const task = this.store.readTask(taskId);
      if (!task.ok) return task;
      if (task.data.status !== "active")
        return failure("invalid_transition", "only an active task can register a judge");
      if (sameHostRef(task.data.intent.provenance.session, judgeSession))
        return failure(
          "permission_denied",
          `session ${judgeSession.handle} is the lead of task ${taskId}, so it cannot judge its own work: spawn a reviewer or verifier subagent (workit-verifier, workit-reviewer) to judge and report`,
        );
      // Idempotent when this judge session already holds a bound judge row on this task.
      const existingBySession = task.data.workers.find(
        (candidate) =>
          isRegisteredJudge(candidate) &&
          sameHostRef(candidate.data.session, judgeSession) &&
          candidate.data.binding?.role === "reviewer" &&
          candidate.data.binding.lead === validBinding.lead,
      );
      if (existingBySession) return success(task.data.revision, null, existingBySession);
      const workerCollision = task.data.workers.some((candidate) => {
        if (isRegisteredJudge(candidate)) return false;
        const candidateHandle = hostHandleOf(candidate.data.session);
        return (
          candidateHandle !== null &&
          sameChildAsJudge(candidateHandle, judgeSession.handle, [
            validBinding.lead,
            candidate.data.binding?.lead,
            hostHandleOf(candidate.data.coordinator),
            hostHandleOf(task.data.intent.provenance.session),
          ])
        );
      });
      if (workerCollision)
        return failure(
          "permission_denied",
          `session ${judgeSession.handle} is already an assigned worker on task ${taskId}, not a judge`,
        );
      const existingById = task.data.workers.find(
        (candidate) => candidate.id === validBinding.workerId,
      );
      if (existingById) {
        if (
          isRegisteredJudge(existingById) &&
          sameHostRef(existingById.data.session, judgeSession) &&
          sameValue(existingById.data.binding, validBinding)
        )
          return success(task.data.revision, null, existingById);
        return failure(
          "permission_denied",
          `worker ${validBinding.workerId} is an assigned worker on task ${taskId}, not a judge`,
        );
      }
      const workspace = this.store.readWorkspace();
      if (!workspace.ok) return workspace;
      const lineage = resolveChild({
        binding: validBinding,
        workerId: null,
        repo,
        task: task.data,
        workspaceId: workspace.data?.id ?? null,
        actor: judgeSession.handle,
      });
      if (lineage.kind !== "judge")
        return failure(
          "permission_denied",
          lineage.kind === "refused" ? lineage.text : "judge binding failed lineage validation",
        );
      const now = trustedNow(this.context);
      const changed = this.store.mutateTask(
        task.data.id,
        task.data.revision,
        (current, mutation) => {
          const entry: Entry<Worker> = {
            id: validBinding.workerId,
            recordedAt: mutation.now,
            provenance: {
              kind: this.context.provenanceKind ?? "host_observed",
              host,
              session: {
                kind: "host",
                host,
                handle: validBinding.lead ?? this.context.caller.actor,
              },
              workerId: null,
            },
            data: {
              assignment: {
                role: "reviewer",
                objective: "independent review of the lead's task",
                scope: current.intent.data.scope,
                decisionIds: [],
                requirementIds: [],
                candidateId: null,
                stoppingCondition: "report the verdict",
              },
              state: "stopped",
              session: judgeSession,
              ...(validBinding.lead === null
                ? {}
                : { coordinator: { kind: "host" as const, host, handle: validBinding.lead } }),
              report: null,
              binding: validBinding,
            },
          };
          return success(mutation.revision, null, {
            ...current,
            workers: [...current.workers, entry],
          });
        },
        now,
      );
      if (!changed.ok) return changed;
      const registered = changed.data.workers.find(
        (candidate) => candidate.id === validBinding.workerId,
      );
      return registered
        ? success(changed.data.revision, null, registered)
        : failure("recovery_required", "judge disappeared during registration");
    });
  }

  /**
   * Update host-managed operational fields on an existing worker row (state,
   * host-captured report, scope description holds/leases, recordedAt). Never
   * adds/removes rows and never mutates worker identity, provenance, role,
   * scope paths/exclusions, session, coordinator, or binding.
   */
  updateWorker(
    taskId: string,
    workerId: string,
    patch:
      | WorkerRowPatch
      | ((row: Entry<Worker>, task: TaskRecord, now: Utc) => WorkerRowPatch | null),
  ): Result<Entry<Worker>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    if (this.isDelegatedCaller())
      return failure("permission_denied", "helpers cannot update worker rows");
    return retryFilledRevisions({ task: true, workspace: false }, () => {
      const task = this.store.readTask(taskId);
      if (!task.ok) return task;
      const row = task.data.workers.find((candidate) => candidate.id === workerId);
      if (!row) return failure("not_found", "worker not found");
      const now = trustedNow(this.context);
      const next = typeof patch === "function" ? patch(row, task.data, now) : patch;
      if (next === null) return success(task.data.revision, null, row);
      const nextScope =
        next.scopeDescription !== undefined &&
        next.scopeDescription !== row.data.assignment.scope.description
          ? { ...row.data.assignment.scope, description: next.scopeDescription }
          : row.data.assignment.scope;
      const nextAssignment =
        nextScope === row.data.assignment.scope
          ? row.data.assignment
          : { ...row.data.assignment, scope: nextScope };
      const nextState = next.state ?? row.data.state;
      if (isRegisteredJudge(row) && nextState !== "stopped")
        return failure(
          "permission_denied",
          `worker ${workerId} is a registered judge on task ${taskId} and must remain stopped`,
        );
      const nextReport = next.report === undefined ? row.data.report : next.report;
      const nextRecordedAt = next.recordedAt ?? row.recordedAt;
      if (
        nextAssignment === row.data.assignment &&
        nextState === row.data.state &&
        sameValue(nextReport, row.data.report) &&
        nextRecordedAt === row.recordedAt
      )
        return success(task.data.revision, null, row);
      const updatedRow: Entry<Worker> = {
        ...row,
        recordedAt: nextRecordedAt,
        data: {
          ...row.data,
          assignment: nextAssignment,
          state: nextState,
          report: nextReport,
        },
      };
      const changed = this.store.mutateTask(
        task.data.id,
        task.data.revision,
        (current, mutation) =>
          success(mutation.revision, null, {
            ...current,
            workers: current.workers.map((candidate) =>
              candidate.id === workerId ? updatedRow : candidate,
            ),
          }),
        now,
      );
      if (!changed.ok) return changed;
      const updated = changed.data.workers.find((candidate) => candidate.id === workerId);
      return updated
        ? success(changed.data.revision, null, updated)
        : failure("recovery_required", "worker disappeared during update");
    });
  }

  observeWorkerLifecycle(input: NativeWorkerObservation): Result<Entry<Worker>> {
    const root = this.contextRootError();
    if (!root.ok) return root;
    if (
      this.context.workerId !== undefined &&
      this.context.workerId !== null &&
      this.context.workerId !== input.workerId
    )
      return failure("permission_denied", "worker observation does not match the caller");
    const task = this.store.readTask(input.taskId);
    if (!task.ok) return task;
    const workspace = this.store.readWorkspace();
    if (!workspace.ok) return workspace;
    if (!workspace.data) return failure("not_found", "workspace not found");
    const authority = verifyNativeWorker(
      this.context.nativeWorker,
      {
        observation: input.observation,
        expected: { ...input, workspaceId: workspace.data.id },
        caller: this.context.caller,
      },
      {
        owner: this.authorityOwner,
        store: this.store,
        root: this.store.root,
        caller: this.context.caller,
      },
    );
    if (!authority.ok) return authority;
    return applyWorkerLifecycle({
      ...input,
      store: this.store,
      authority: authority.data,
      authorityOwner: this.authorityOwner,
      caller: this.context.caller,
      now: trustedNow(this.context),
    });
  }

  private summary(task: TaskRecord, owner?: WorkspaceRecord): Result<TaskSummary> {
    const workspace = owner ? success(null, null, owner) : this.store.readWorkspace();
    if (!workspace.ok) return workspace;
    if (!workspace.data) return failure("not_found", "workspace not found");
    return success(task.revision, workspace.data.revision, {
      id: task.id,
      revision: task.revision,
      workspaceRevision: workspace.data.revision,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      runtime: task.runtime ?? null,
      objective: task.intent.data.objective,
      status: task.status,
      closure: task.closure,
      progress: task.progress,
    });
  }

  /** Compact task context for per-turn host injection (task-view.ts). */
  compactContext(
    taskId: string | null,
    freshness?: Freshness,
    origin: { origin: string; taskId: string } | null = null,
  ): Result<string> {
    return compactContext(this.store, this.context, taskId, freshness, origin);
  }

  private view(task: TaskRecord, capture = true, freshness?: Freshness): Result<TaskView> {
    return taskView(this.store, this.context, task, capture, freshness);
  }

  private transition(input: any, status: "active" | "paused"): Result<TaskSummary> {
    const task = this.store.readTask(input.taskId);
    if (!task.ok) return task;
    const helper = this.helperTaskGuard(task.data);
    if (!helper.ok) return helper;
    if (
      (status === "paused" && task.data.status !== "active") ||
      (status === "active" && task.data.status !== "paused")
    )
      return failure("invalid_transition", `cannot transition ${task.data.status} to ${status}`);
    const workspace = this.store.readWorkspace();
    if (!workspace.ok) return workspace;
    if (!workspace.data) return failure("not_found", "workspace not found");
    this.fillRevisions(input, task.data, workspace.data);
    const blocker = status === "paused" ? null : this.activeWorkerBlocker(task.data);
    if (blocker) return blocker;
    const changed = this.store.mutateTaskAndWorkspace({
      taskId: task.data.id,
      expectedRevision: input.expectedRevision,
      expectedWorkspaceRevision: input.expectedWorkspaceRevision,
      now: trustedNow(this.context),
      workspace: (unchanged, context) => success(context.revision, context.revision, unchanged),
      task: (current, context) =>
        success(context.revision, null, {
          ...current,
          status,
          progress: current.progress,
          pauseReason: status === "paused" ? (input.reason ?? null) : null,
        }),
    });
    if (!changed.ok) return changed;
    return this.summary(changed.data.task);
  }

  private progress(input: any): Result<TaskSummary> {
    const task = this.store.readTask(input.taskId);
    if (!task.ok) return task;
    const helper = this.helperTaskGuard(task.data);
    if (!helper.ok) return helper;
    if (task.data.status === "closed")
      return failure("invalid_transition", "closed task cannot update progress");
    this.fillRevisions(input, task.data);
    const changed = this.store.mutateTask(
      task.data.id,
      input.expectedRevision,
      (current, context) =>
        success(context.revision, null, { ...current, progress: input.progress }),
      trustedNow(this.context),
    );
    if (!changed.ok) return changed;
    return this.summary(changed.data);
  }

  private revise(input: any): Result<TaskSummary> {
    const task = this.store.readTask(input.taskId);
    if (!task.ok) return task;
    const helper = this.helperTaskGuard(task.data);
    if (!helper.ok) return helper;
    if (task.data.status === "closed")
      return failure("invalid_transition", "closed task cannot be revised");
    const workspace = this.store.readWorkspace();
    if (!workspace.ok) return workspace;
    if (!workspace.data) return failure("not_found", "workspace not found");
    const revisionBlocker = this.activeWorkerBlocker(task.data);
    if (revisionBlocker) return revisionBlocker;
    this.fillRevisions(input, task.data, workspace.data);
    const changed = this.store.mutateTaskAndWorkspace({
      taskId: task.data.id,
      expectedRevision: input.expectedRevision,
      expectedWorkspaceRevision: input.expectedWorkspaceRevision,
      now: trustedNow(this.context),
      workspace: (unchanged, context) => success(context.revision, context.revision, unchanged),
      task: (current, context) =>
        success(context.revision, null, {
          ...current,
          intent: {
            id: newId(),
            recordedAt: context.now,
            provenance: provenance(this.context),
            data: input.intent,
          },
          policy: null,
          progress: { ...current.progress, summary: `Revised: ${input.reason}` },
        }),
    });
    if (!changed.ok) return changed;
    return this.summary(changed.data.task);
  }

  private close(input: any): Result<TaskSummary> {
    const task = this.store.readTask(input.taskId);
    if (!task.ok) return task;
    const helper = this.helperTaskGuard(task.data);
    if (!helper.ok) return helper;
    if (task.data.status !== "active" && task.data.status !== "paused")
      return failure("invalid_transition", "closed task cannot be reopened or closed again");
    const workspace = this.store.readWorkspace();
    if (!workspace.ok) return workspace;
    if (!workspace.data) return failure("not_found", "workspace not found");
    const blocker = this.activeWorkerBlocker(task.data);
    if (blocker) return blocker;
    this.fillRevisions(input, task.data, workspace.data);
    const { findings } = task.data;
    if (input.outcome !== "stopped" && findings.some((item) => item.data.disposition === "open"))
      return failure("requirements_unsatisfied", "open findings must be resolved before closure");
    const cited = (key: "evidenceIds" | "decisionIds") => [
      ...new Set(findings.flatMap((item) => item.data.resolution?.[key] ?? [])),
    ];
    const changed = this.store.mutateTaskAndWorkspace({
      taskId: task.data.id,
      expectedRevision: input.expectedRevision,
      expectedWorkspaceRevision: input.expectedWorkspaceRevision,
      now: trustedNow(this.context),
      workspace: (value, context) => success(context.revision, context.revision, value),
      task: (value, context) =>
        success(context.revision, null, {
          ...value,
          status: "closed",
          closure: {
            outcome: input.outcome,
            at: context.now,
            summary: input.summary,
            decisionIds: cited("decisionIds"),
            evidenceIds: cited("evidenceIds"),
          },
        }),
    });
    if (!changed.ok) return changed;
    return this.summary(changed.data.task);
  }
}
