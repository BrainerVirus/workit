import {
  TaskStore,
  WorkitCore,
  newId,
  success,
  type TaskRecord,
  type WorkspaceRecord,
} from "@workit-dev/core/src/core";
import { mintBinding, parseBindingLine, repoIdentity } from "@workit-dev/core/src/core/lineage";
import type { WorkerBinding } from "@workit-dev/core/src/core/worker-binding";
import { childSessionId } from "@workit-dev/core/src/host-session";
import { holdsLiveState } from "@workit-dev/core/src/core/workers";
import { selectFanout } from "@workit-dev/core/src/fanout";
import { currentBranch, worktreeTree } from "@workit-dev/core/src/git/rev";
import { nativeWorkerFor, workerCoordinatorFor, type DirectChildren } from "../tools/workit";
import { sameWorkspace } from "../shared/session";
import { spoolDenial } from "@workit-dev/core/src/hooks/deny-spool";
import { endSession, reapAtStart } from "@workit-dev/core/src/hooks/teardown";
import { roleForAgentType } from "@workit-dev/core/src/core/role-models";
import { ambiguousLaunch, matchBinding, matchLaunch, WORKER_ROLE } from "./launch-match";

/** V2 session facts the lifecycle binds to. `directory` is
 * `Session.Info.location.directory`; `outcome` is the terminal marker the host
 * records at `time.idle`. */
export type V2SessionInfo = {
  id: string;
  parentID?: string;
  directory?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
};

export type V2LifecycleDeps = {
  root: string;
  getSession: (sessionID: string) => Promise<V2SessionInfo | null>;
};

type V2ToolEvent = {
  tool: string;
  sessionID: string;
  id: string;
  input: unknown;
};

type V2ToolAfterEvent = V2ToolEvent &
  (
    | { status: "completed"; result: { output?: unknown; content?: unknown; metadata?: unknown } }
    | { status: "error"; error: unknown }
  );

type V2Event = {
  id?: string;
  type?: string;
  data?: unknown;
  location?: { directory?: unknown };
};

/** One coordinator `subagent` call correlated with the worker it launches.
 * In-memory only: a plugin restart loses it, and the worker stays `assigned`
 * until the lead cancels or reassigns it. */
type PreparedDispatch = {
  taskId: string;
  workerId: string;
  callID: string;
  childID: string | null;
  /** The launch's `description`: OpenCode titles the child session with it. */
  title: string | null;
  /** Persisted on the worker when its child starts (#1205); none when the store has no repository identity. */
  binding: WorkerBinding | null;
  completionReport?: { outcome: "completed"; summary: string; evidenceIds: []; findingIds: [] };
};

export type V2Lifecycle = {
  directChildren: DirectChildren;
  executeBefore: (event: V2ToolEvent) => Promise<void>;
  executeAfter: (event: V2ToolAfterEvent) => Promise<void>;
  handleEvent: (event: V2Event) => Promise<void>;
  pendingLaunch: (coordinator: string) => boolean;
};

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** A subagent launch Workit refuses on purpose: the only throw the launch veto spools as a denial. */
class LaunchRefused extends Error {}

/** Session handles are opaque: only non-empty strings are accepted, and every
 * binding is proven by session observation and persisted worker state. */
const sessionIDOf = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const parentOf = (session: V2SessionInfo | null): string | undefined =>
  typeof session?.parentID === "string" && session.parentID ? session.parentID : undefined;

/**
 * The resume brief that continues the slice a worker's worktree is on:
 * `workit fanout brief <slice> --name <plan> --mode resume`. The slice is
 * found by branch (a race attempt branch `<branch>-try<n>` counts as its
 * slice); null with no plan or no match.
 */
const resumeBriefCommand = (root: string, directory: string | undefined): string | null => {
  const branch = directory ? currentBranch(directory) : null;
  const plan = branch ? selectFanout(root, null, branch) : null;
  const slice =
    branch && plan?.ok
      ? plan.data.slices.find(
          (entry) =>
            entry.branch === branch ||
            (branch.startsWith(`${entry.branch}-try`) &&
              /^\d+$/u.test(branch.slice(entry.branch.length + 4))),
        )
      : undefined;
  return slice && plan?.ok
    ? `workit fanout brief ${slice.id} --name ${plan.data.name} --mode resume`
    : null;
};

/** The shipped judge agents (agents.ts): a launch of one needs no slice assignment (#1150). */
const JUDGE_AGENTS = new Set(["workit-verifier", "workit-reviewer"]);

const judgeAgentOf = (input: unknown): string | null => {
  const agent = record(input).agent;
  return typeof agent === "string" && JUDGE_AGENTS.has(agent) ? agent : null;
};

/** The exact workit_worker call that assigns `assignment` again on `taskId`, run as printed. */
const assignCall = (
  taskId: string,
  assignment: { role: string; objective: string; stoppingCondition: string },
): string =>
  `workit_worker ${JSON.stringify({
    action: "assign",
    taskId,
    role: assignment.role,
    objective: assignment.objective,
    stoppingCondition: assignment.stoppingCondition,
  })}`;

/** The assignment a launch describes: its role, its description (or first prompt line) as objective. */
const launchAssignment = (
  input: unknown,
): { role: string; objective: string; stoppingCondition: string } => {
  const fields = record(input);
  const prompt = typeof fields.prompt === "string" ? fields.prompt : "";
  const selector = roleForAgentType(fields.agent, prompt);
  const described =
    typeof fields.description === "string" && fields.description.trim()
      ? fields.description.trim()
      : (prompt
          .split("\n")
          .find((line) => line.trim())
          ?.trim() ?? "");
  return {
    role: (selector && WORKER_ROLE[selector.role]) || "implementer",
    objective: (described || "the work this subagent launch describes").slice(0, 200),
    stoppingCondition: "report back to the coordinator when the objective is met or blocked",
  };
};

/**
 * What continues the work of a worker that already reported: its fanout
 * slice's resume brief; with no slice, a judge's next round is a new judge
 * launch, and any other worker's the exact assignment of a fresh one.
 */
const continueWith = (
  taskId: string,
  assignment: { role: string; objective: string; stoppingCondition: string },
  directory: string | undefined,
  root: string,
): string => {
  const brief = resumeBriefCommand(root, directory);
  if (brief) return `continue the slice with a fresh worker: ${brief}`;
  if (assignment.role === "reviewer")
    return "for another round, launch a new workit-verifier (or workit-reviewer) subagent without a sessionID: a judge needs no worker assignment";
  return `continue with a fresh worker: ${assignCall(taskId, assignment)}, then launch a new subagent without a sessionID`;
};

/**
 * Why a session that is no trusted lead may not launch a subagent. A
 * subagent itself (nested delegation is a recorded host limit, #1141) is told
 * what to do instead; another workspace's session is told where to launch.
 */
const lineageDenial = (session: V2SessionInfo | null, root: string): string =>
  parentOf(session) !== undefined
    ? "delegation_lineage_denied: native subagent workers must be direct children of the coordinator, and this session is itself a subagent: a worker cannot launch subagents of its own (OpenCode workers run one level deep, #1141). Do the reading yourself with your own read, grep and glob tools, or end your turn with a report that names the extra work so the coordinator launches another worker"
    : `delegation_lineage_denied: native subagent workers must be direct children of the coordinator, and this session is no coordinator of the workspace at ${root}; launch the subagent from the OpenCode session open in that directory`;

/** Longest launch field value the retry shows; a longer prompt is elided, not repeated. */
const RETRY_FIELD = 120;

/**
 * A sessionID that names no direct child of this coordinator (often an
 * invented one): a sessionID only continues a launched child, so the retry
 * is the same call without it (#1199).
 */
const unknownContinuation = (input: unknown): string => {
  const { sessionID, ...rest } = record(input);
  const retry = Object.fromEntries(
    Object.entries(rest).map(([key, value]) => [
      key,
      typeof value === "string" && value.length > RETRY_FIELD
        ? `${value.slice(0, RETRY_FIELD)}… (unchanged)`
        : value,
    ]),
  );
  return `delegation_lineage_denied: a continuation sessionID must name an existing direct child of the coordinator, and ${JSON.stringify(sessionID)} names none (a sessionID only continues a subagent this session launched; never invent one). To start a new worker, omit sessionID and launch again with the rest unchanged: subagent ${JSON.stringify(retry)}`;
};

type Candidate = { task: TaskRecord; entry: TaskRecord["workers"][number] };

const hostRef = (handle: string) => ({ kind: "host" as const, host: "opencode" as const, handle });

/** This checkout's repository identity (core/lineage.ts), or null when its store does not resolve. */
const repoOf = (store: TaskStore): string | null => {
  const location = store.location();
  return location.ok ? repoIdentity(location.data) : null;
};

/** The brief command that renders `name`'s binding again, in this checkout. */
const rerender = (name: string): string =>
  `\`workit fanout brief ${name.replace(/\+try\d+$/u, "")} --name <plan>\``;

/** A brief's `BINDING:` line from another repository: render it here (#1205). */
const foreignBinding = (carried: WorkerBinding, repo: string | null): string =>
  `delegation_lineage_denied: this launch's BINDING: line is for repository ${carried.repo}, but this checkout's store is repository ${repo ?? "(unresolved)"}; render the brief in this checkout (${rerender(carried.workerId)}) and launch with its text unchanged`;

/** A brief's `BINDING:` line rendered for another task than this branch's. */
const staleBinding = (carried: WorkerBinding, taskId: string): string =>
  `recovery_required: this launch's BINDING: line names task ${carried.taskKey}, but the current branch's task is ${taskId}; render the brief again on this branch (${rerender(carried.workerId)}) and launch with it`;

/**
 * The batch half of an ambiguous refusal (#1199): a lead that launched several
 * unnamed subagents at once retries them all in one step, each launch with its
 * own worker's line. Every free assigned worker is listed when the refusal
 * above named only some of them. A launch still binds only the worker it names.
 */
const batchRetry = (free: Candidate[], listed: Candidate[]): string => {
  const shown = new Set(listed.map(({ entry }) => entry.id));
  const rest = free.filter(({ entry }) => !shown.has(entry.id));
  const lines = rest
    .map(
      ({ entry }) =>
        `\`WORKIT WORKER ID: ${entry.id}\` for ${entry.data.assignment.role}: ${entry.data.assignment.objective}`,
    )
    .join("; ");
  return `. Launching several at once: put one worker's line in each prompt (\`WORKER: <id>\` and \`WORKIT WORKER ID: <id>\` both bind) and relaunch them together${lines ? `; the other assigned workers: ${lines}` : ""}`;
};

const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      record(part).type === "text" ? String((part as { text?: unknown }).text ?? "") : "",
    )
    .join("\n");
};

/**
 * V2 subagent lifecycle: direct-child lineage and concurrent fresh launches
 * (#640). Each `subagent` call reserves, in memory and by its call id, the
 * assigned worker its prompt is for (launch-match.ts); concurrent calls
 * reserve distinct workers. The worker turns `running` only when its child
 * session is observed as a direct child of the coordinator: by the call's own
 * result, or by `session.created` when the child's title (the launch's
 * description) names exactly one open launch.
 */
export const createV2Lifecycle = (deps: V2LifecycleDeps): V2Lifecycle => {
  const { root } = deps;
  const directChildren: DirectChildren = new Map();
  /** Children launched as judges without an assignment (#1150): they continue unmanaged. */
  const judgeChildren = new Set<string>();
  // coordinator -> call id -> launch. Reservation is synchronous (no await
  // between reading the free workers and recording the launch), so two
  // concurrent calls never reserve the same worker.
  const dispatches = new Map<string, Map<string, PreparedDispatch>>();
  const pendingOf = (coordinator: string): PreparedDispatch[] => [
    ...(dispatches.get(coordinator)?.values() ?? []),
  ];
  const dropDispatch = (coordinator: string, callID: string): void => {
    const open = dispatches.get(coordinator);
    open?.delete(callID);
    if (open?.size === 0) dispatches.delete(coordinator);
  };
  const lifecycleBindings = new Map<
    string,
    { parentID: string; taskId: string; workerId: string }
  >();
  const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const readSession = async (sessionID: string): Promise<V2SessionInfo | null> => {
    try {
      const info = await deps.getSession(sessionID);
      if (!info || typeof info !== "object" || info.id !== sessionID) return null;
      return info;
    } catch {
      return null;
    }
  };

  const trustedLead = async (coordinator: string): Promise<V2SessionInfo | null> => {
    const session = await readSession(coordinator);
    if (!session || parentOf(session) !== undefined) return null;
    if (!sameWorkspace(root, session.directory)) return null;
    return session;
  };

  const managedByCoordinator = (
    task: TaskRecord,
    workspace: WorkspaceRecord,
    coordinator: string,
  ): boolean =>
    task.status === "active" &&
    task.workspaceId === workspace.id &&
    ((task.intent.provenance.session?.kind === "host" &&
      task.intent.provenance.session.host === "opencode" &&
      task.intent.provenance.session.handle === coordinator) ||
      task.workers.some(
        (entry) =>
          entry.provenance.session?.kind === "host" &&
          entry.provenance.session.host === "opencode" &&
          entry.provenance.session.handle === coordinator,
      ));

  const ownsActiveTask = (coordinator: string): boolean => {
    try {
      const store = new TaskStore(root);
      const workspace = store.readWorkspace();
      const listed = store.listTasks();
      if (!workspace.ok || !workspace.data || !listed.ok) return false;
      return listed.data.some((task) => managedByCoordinator(task, workspace.data!, coordinator));
    } catch {
      return false;
    }
  };

  const revisions = (taskId: string) => {
    const store = new TaskStore(root);
    const task = store.readTask(taskId);
    const workspace = store.readWorkspace();
    return task.ok && workspace.ok && workspace.data
      ? {
          expectedRevision: task.data.revision,
          expectedWorkspaceRevision: workspace.data.revision,
        }
      : null;
  };

  /** The task bound to this checkout's branch right now (#264), if any. */
  const currentTaskId = (store: TaskStore): string | null => {
    const report = store.keyReport();
    return report.ok ? (report.data.bound[0]?.id ?? null) : null;
  };

  /** Every assigned worker is already launching: the exact cancel calls that release them (review L3). */
  const unsettledLaunch = (coordinator: string): string => {
    const workerIds = pendingOf(coordinator).map((pending) => pending.workerId);
    const cancel =
      workerIds.length > 0
        ? workerIds
            .map(
              (workerId) =>
                `workit_worker {"action":"cancel","workerId":"${workerId}","reason":"launch not observed"}`,
            )
            .join(" or ")
        : 'workit_worker {"action":"cancel","workerId":"<id>","reason":"launch not observed"} for the stuck worker';
    return `recovery_required: a previous native subagent launch is unsettled and holds every assigned worker; wait for it to settle, assign another worker for this launch, or ${cancel} before launching again`;
  };

  /**
   * Why no worker is attributable (#264): the coordinator's workers left
   * assigned or running on other tasks, each with the exact cancel call.
   */
  const unboundLaunch = (coordinator: string, input: unknown = null): string => {
    const store = new TaskStore(root);
    const current = currentTaskId(store);
    const base =
      current === null
        ? 'recovery_required: this branch has no Workit task yet; start it (workit_task start, or `workit task start "<objective>"`), then assign a worker on it with workit_worker before launching a native task'
        : `recovery_required: no assigned Workit worker is attributable to this coordinator on the current branch's task (worker assignments are branch-scoped: they follow the task of the branch checked out when the launch happens); assign one on this branch's task, then launch again: ${assignCall(current, launchAssignment(input))} (a workit-verifier or workit-reviewer launch needs none)`;
    const listed = store.listTasks();
    if (!listed.ok) return base;
    const stale = listed.data.flatMap((task) =>
      task.status === "active" && task.id !== current
        ? task.workers
            .filter(
              (worker) =>
                (worker.data.state === "assigned" || worker.data.state === "running") &&
                worker.provenance.session?.kind === "host" &&
                worker.provenance.session.handle === coordinator,
            )
            .map(
              (worker) =>
                `workit_worker {"action":"cancel","taskId":"${task.id}","workerId":"${worker.id}","reason":"stale worker from another branch"}`,
            )
        : [],
    );
    return stale.length > 0
      ? `${base}. Workers of this coordinator are still open on other tasks; cancel any that are stale: ${stale.join("; ")}`
      : base;
  };

  /**
   * A lead who switches branches leaves its assigned worker on the old
   * branch's task (#316). With exactly one such unlaunched worker and an
   * active task on this branch, assign the same brief here and cancel the
   * old entry with a reason that names both tasks. Anything ambiguous or
   * refused falls back to the branch-scoped hint.
   */
  const rebindStaleWorker = (
    coordinator: string,
    current: string,
    stale: { task: TaskRecord; entry: TaskRecord["workers"][number] }[],
  ): boolean => {
    if (stale.length !== 1) return false;
    const { task: from, entry } = stale[0];
    const store = new TaskStore(root);
    const target = store.readTask(current);
    if (!target.ok || target.data.status !== "active") return false;
    const core = new WorkitCore(store, {
      root,
      caller: { host: "opencode", actor: coordinator },
      capabilities: [],
      constraints: [],
      now,
    });
    const assigned = core.worker({
      schemaVersion: 1,
      action: "assign",
      taskId: current,
      assignment: entry.data.assignment,
    });
    if (!assigned.ok) return false;
    const cancelled = core.worker({
      schemaVersion: 1,
      action: "cancel",
      taskId: from.id,
      workerId: entry.id,
      reason: `rebound to task ${current} (worker ${assigned.data.id}) after a branch switch`,
    });
    const latest = store.readTask(current);
    if (cancelled.ok && latest.ok)
      core.task({
        schemaVersion: 1,
        action: "progress",
        taskId: current,
        progress: {
          ...latest.data.progress,
          summary: `${latest.data.progress.summary} (worker ${assigned.data.id} rebound from task ${from.id} after a branch switch)`,
        },
      });
    return cancelled.ok;
  };

  const prepareDispatch = (
    coordinator: string,
    callID: string,
    input: unknown,
    judge = false,
  ): "prepared" | "unsettled" | "unbound" | "unmanaged" | { refused: string } => {
    const store = new TaskStore(root);
    const workspace = store.readWorkspace();
    const listed = store.listTasks();
    if (!workspace.ok || !workspace.data || !listed.ok) return "unmanaged";
    const managed = listed.data.filter((task) =>
      managedByCoordinator(task, workspace.data!, coordinator),
    );
    if (managed.length === 0) return "unmanaged";
    const fields =
      typeof input === "object" && input !== null ? (input as Record<string, unknown>) : null;
    // A generated brief's `BINDING:` line names its worker (#1205); it is a
    // claim, checked against this store's repository and this coordinator's
    // assigned workers. Without one, the `WORKER:` matching below applies.
    const carried = parseBindingLine(typeof fields?.prompt === "string" ? fields.prompt : "");
    const repo = repoOf(store);
    if (carried && carried.repo !== repo) return { refused: foreignBinding(carried, repo) };
    const eligible = managed.flatMap((task) =>
      task.workers
        .filter(
          (entry) =>
            entry.data.state === "assigned" &&
            entry.data.session === null &&
            entry.provenance.session?.kind === "host" &&
            entry.provenance.session.host === "opencode" &&
            entry.provenance.session.handle === coordinator,
        )
        .map((entry) => ({ task, entry })),
    );
    // Only the current branch's task binds a launch (#264): a worker left on
    // another branch's task never blocks or captures one. Without a task
    // here the lead starts this branch's task and assigns a worker first.
    const current = currentTaskId(store);
    const reserved = new Set(pendingOf(coordinator).map((pending) => pending.workerId));
    // A judge binds only a reviewer assignment, or the worker its prompt names (#1150).
    const text = judge ? JSON.stringify(input ?? null) : "";
    let here = eligible.filter(
      (item) =>
        item.task.id === current &&
        (!judge || item.entry.data.assignment.role === "reviewer" || text.includes(item.entry.id)),
    );
    if (here.length === 0 && current !== null && !judge) {
      const stale = eligible.filter((item) => item.task.id !== current);
      if (rebindStaleWorker(coordinator, current, stale)) {
        const refreshed = store.readTask(current);
        here = refreshed.ok
          ? refreshed.data.workers
              .filter(
                (entry) =>
                  entry.data.state === "assigned" &&
                  entry.data.session === null &&
                  entry.provenance.session?.kind === "host" &&
                  entry.provenance.session.handle === coordinator,
              )
              .map((entry) => ({ task: refreshed.data, entry }))
          : [];
      }
    }
    if (here.length === 0) return "unbound";
    const free = here.filter(({ entry }) => !reserved.has(entry.id));
    const taken = [
      ...reserved,
      ...eligible.filter((item) => item.task.id !== current).map(({ entry }) => entry.id),
    ];
    if (free.length === 0) return "unsettled";
    const match = carried
      ? matchBinding(
          carried.workerId,
          free,
          taken,
          here.filter(({ entry }) => reserved.has(entry.id)),
        )
      : matchLaunch(input, free, taken);
    if (match === null) {
      if (judge) return "unbound";
      const name = carried!.workerId;
      const assignment = launchAssignment(input);
      return {
        refused: `recovery_required: this launch's BINDING: line names worker ${name}, and no free assigned worker of this coordinator on the current branch's task has that id or slice name; assign it (its objective naming the slice), then launch again with the brief unchanged: ${assignCall(here[0].task.id, { ...assignment, objective: `${name}: ${assignment.objective}`.slice(0, 200) })}`,
      };
    }
    if (match.kind === "ambiguous")
      return {
        refused: `${ambiguousLaunch(match.items, match.named)}${batchRetry(free, match.items)}`,
      };
    if (match.kind === "named_elsewhere")
      return reserved.has(match.workerId)
        ? {
            refused: `recovery_required: worker ${match.workerId} is already being launched by another subagent call; wait for it to settle, or workit_worker {"action":"cancel","workerId":"${match.workerId}","reason":"launch not observed"} before launching it again`,
          }
        : { refused: `${unboundLaunch(coordinator)} (worker ${match.workerId} is not on it)` };
    const { task, entry } = match.item;
    if (carried && carried.taskKey !== null && carried.taskKey !== task.id)
      return { refused: staleBinding(carried, task.id) };
    // The line's slice id and lead are replaced by the worker and coordinator the launch binds.
    const minted =
      repo === null
        ? null
        : mintBinding({
            workerId: entry.id,
            taskKey: task.id,
            repo,
            role: entry.data.assignment.role,
            lead: coordinator,
          });
    let title = typeof fields?.description === "string" ? fields.description : null;
    // OpenCode titles the child with the description; two open launches with
    // one title could not be told apart at session.created, so this one gets
    // its worker's id appended (in place: the host runs the tool with it).
    if (
      fields &&
      title !== null &&
      pendingOf(coordinator).some((pending) => pending.title === title)
    ) {
      title = `${title} [${entry.id}]`;
      fields.description = title;
    }
    const open = dispatches.get(coordinator) ?? new Map<string, PreparedDispatch>();
    open.set(callID, {
      taskId: task.id,
      workerId: entry.id,
      callID,
      childID: null,
      title,
      binding: minted?.ok ? minted.data : null,
    });
    dispatches.set(coordinator, open);
    return "prepared";
  };

  /**
   * Applies `change` to task `taskId` (null: nothing to change), retrying a
   * concurrent write; whether the task now holds it.
   */
  const changeTask = (
    taskId: string,
    change: (task: TaskRecord, now: string) => TaskRecord | null,
  ): boolean => {
    const store = new TaskStore(root);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const task = store.readTask(taskId);
      if (!task.ok) return false;
      if (change(task.data, now()) === null) return true;
      const written = store.mutateTask(taskId, task.data.revision, (current, mutation) =>
        success(mutation.revision, null, change(current, mutation.now) ?? current),
      );
      if (written.ok) return true;
      if (written.code !== "revision_conflict") return false;
    }
    return false;
  };

  /** A started worker keeps its binding in the ledger, so a restarted plugin still resolves its child (#1205). */
  const persistBinding = (pending: PreparedDispatch): void => {
    const binding = pending.binding;
    if (binding === null) return;
    changeTask(pending.taskId, (task) =>
      task.workers.some((entry) => entry.id === pending.workerId && !entry.data.binding)
        ? {
            ...task,
            workers: task.workers.map((entry) =>
              entry.id === pending.workerId
                ? { ...entry, data: { ...entry.data, binding } }
                : entry,
            ),
          }
        : null,
    );
  };

  /** The persisted judge row of `child` launched by `coordinator`, if any. */
  const judgeRowOf = (coordinator: string, child: string, tasks: TaskRecord[]) => {
    const actor = childSessionId(coordinator, child);
    return tasks
      .flatMap((task) => (task.status === "active" ? task.workers : []))
      .find(
        (entry) =>
          entry.data.binding?.role === "reviewer" &&
          entry.data.binding.lead === coordinator &&
          entry.data.session?.kind === "host" &&
          entry.data.session.handle === actor,
      );
  };

  /**
   * A judge launched without an assignment (#1150) gets a reviewer binding on
   * the lead's current-branch task, stored as a stopped reviewer row under its
   * `<lead>:<child>` identity: it may record evidence and findings and report
   * as itself, and a restarted plugin still knows it (decision 420f3463).
   */
  const registerJudge = (coordinator: string, child: string): void => {
    const store = new TaskStore(root);
    const taskId = currentTaskId(store);
    const repo = repoOf(store);
    const listed = store.listTasks();
    if (taskId === null || repo === null || !listed.ok) return;
    if (judgeRowOf(coordinator, child, listed.data)) return;
    const minted = mintBinding({
      workerId: newId(),
      taskKey: taskId,
      repo,
      role: "reviewer",
      lead: coordinator,
    });
    if (!minted.ok) return;
    const binding = minted.data;
    changeTask(taskId, (task, recordedAt) =>
      task.status !== "active" || task.workers.some((entry) => entry.id === binding.workerId)
        ? null
        : {
            ...task,
            workers: [
              ...task.workers,
              {
                id: binding.workerId,
                recordedAt,
                provenance: {
                  kind: "host_observed",
                  host: "opencode",
                  session: hostRef(coordinator),
                  workerId: null,
                },
                data: {
                  assignment: {
                    role: "reviewer",
                    objective: "independent review of the lead's task",
                    scope: task.intent.data.scope,
                    decisionIds: [],
                    requirementIds: [],
                    candidateId: null,
                    stoppingCondition: "report the verdict",
                  },
                  state: "stopped",
                  session: hostRef(childSessionId(coordinator, child)),
                  coordinator: hostRef(coordinator),
                  report: null,
                  binding,
                },
              },
            ],
          },
    );
  };

  /** A child already bound to another launch or worker never binds this one. */
  const childTakenElsewhere = (
    coordinator: string,
    pending: PreparedDispatch,
    childID: string,
  ): boolean => {
    const bound = lifecycleBindings.get(childID);
    if (bound && bound.workerId !== pending.workerId) return true;
    return pendingOf(coordinator).some((other) => other !== pending && other.childID === childID);
  };

  const commitDispatchStart = (
    coordinator: string,
    pending: PreparedDispatch,
    childID: string,
    retainPending = false,
  ): boolean => {
    if (childTakenElsewhere(coordinator, pending, childID)) return false;
    pending.childID = childID;
    const current = revisions(pending.taskId);
    if (!current) return false;
    const core = new WorkitCore(new TaskStore(root), {
      root,
      caller: { host: "opencode", actor: coordinator },
      capabilities: [],
      constraints: [],
      now,
      nativeWorker: nativeWorkerFor(directChildren, coordinator),
    });
    const committed = core.observeWorkerLifecycle({
      ...current,
      taskId: pending.taskId,
      workerId: pending.workerId,
      state: "running",
      session: { kind: "host", host: "opencode", handle: childID },
      observation: { event: "running", sessionID: childID },
    });
    if (!committed.ok) return false;
    persistBinding(pending);
    if (!retainPending) dropDispatch(coordinator, pending.callID);
    lifecycleBindings.set(childID, {
      parentID: coordinator,
      taskId: pending.taskId,
      workerId: pending.workerId,
    });
    return true;
  };

  const observeLifecycle = async (
    sessionID: string,
    parentID: string,
    state: "running" | "stopped" | "unknown",
    binding?: { taskId: string; workerId: string },
    deleted = false,
    report?: { outcome: "completed"; summary: string; evidenceIds: []; findingIds: [] },
  ): Promise<boolean> => {
    const store = new TaskStore(root);
    const listed = store.listTasks();
    const workspace = store.readWorkspace();
    if (!listed.ok || !workspace.ok || !workspace.data) return false;
    const persisted = listed.data.flatMap((task) =>
      task.status === "active"
        ? task.workers
            .filter(
              (entry) =>
                entry.id === binding?.workerId ||
                (entry.data.session?.kind === "host" && entry.data.session.handle === sessionID),
            )
            .map((entry) => ({ task, entry }))
        : [],
    );
    const matches = persisted.filter(({ entry }) => entry.data.session?.kind === "host");
    if (binding && matches.length !== 1) return false;
    const selected = binding
      ? persisted.find(
          ({ task, entry }) => task.id === binding.taskId && entry.id === binding.workerId,
        )
      : matches.length === 1
        ? matches[0]
        : undefined;
    if (!selected) return false;
    if (selected.entry.data.session?.kind !== "host") return false;
    if (selected.entry.provenance.session?.kind !== "host") return false;
    if (!binding && deleted) return false;
    if (!deleted) {
      const observed = await readSession(sessionID);
      const observedParent = parentOf(observed);
      if (!observed || !sameWorkspace(root, observed.directory) || !observedParent) return false;
      if (!binding) {
        const coordinator = workerCoordinatorFor(selected.task, selected.entry);
        if (!coordinator || observedParent !== coordinator) return false;
        parentID = coordinator;
      } else if (observedParent !== parentID) return false;
    }
    directChildren.set(sessionID, parentID);
    const core = new WorkitCore(store, {
      root,
      caller: { host: "opencode", actor: parentID },
      capabilities: [],
      constraints: [],
      now,
      nativeWorker: nativeWorkerFor(directChildren, parentID),
    });
    const result = core.observeWorkerLifecycle({
      taskId: selected.task.id,
      workerId: selected.entry.id,
      expectedRevision: selected.task.revision,
      expectedWorkspaceRevision: workspace.data.revision,
      state,
      session: { kind: "host", host: "opencode", handle: sessionID },
      ...(report ? { report } : {}),
      observation: { event: state, sessionID },
    });
    if (!result.ok) return false;
    lifecycleBindings.set(sessionID, {
      parentID,
      taskId: selected.task.id,
      workerId: selected.entry.id,
    });
    return true;
  };

  /** Reconcile observed children and lead-settled stops before reserving a new launch. */
  const reconcilePending = async (coordinator: string): Promise<void> => {
    for (const pending of pendingOf(coordinator)) await reconcileOne(coordinator, pending);
  };

  const reconcileOne = async (coordinator: string, pending: PreparedDispatch): Promise<void> => {
    const task = new TaskStore(root).readTask(pending.taskId);
    if (
      task.ok &&
      task.data.workers.find((worker) => worker.id === pending.workerId)?.data.state === "stopped"
    ) {
      dropDispatch(coordinator, pending.callID);
      return;
    }
    if (!pending.childID) return;
    const info = await readSession(pending.childID);
    if (
      !info ||
      info.id !== pending.childID ||
      parentOf(info) !== coordinator ||
      !sameWorkspace(root, info.directory)
    )
      return;
    directChildren.set(info.id, coordinator);
    const alreadyStarted = lifecycleBindings.get(info.id);
    if (
      (!alreadyStarted ||
        alreadyStarted.parentID !== coordinator ||
        alreadyStarted.taskId !== pending.taskId ||
        alreadyStarted.workerId !== pending.workerId) &&
      !commitDispatchStart(coordinator, pending, info.id, Boolean(info.outcome))
    )
      return;
    const terminal = info.outcome !== undefined || pending.completionReport !== undefined;
    if (!terminal) return;
    const stopped = await observeLifecycle(
      info.id,
      coordinator,
      "stopped",
      {
        taskId: pending.taskId,
        workerId: pending.workerId,
      },
      false,
      info.outcome === "failed" || info.outcome === "interrupted"
        ? undefined
        : pending.completionReport,
    );
    if (stopped) dropDispatch(coordinator, pending.callID);
  };

  const coordinatorVeto = (coordinator: string): string | null => {
    const listed = new TaskStore(root).listTasks();
    if (
      listed.ok &&
      listed.data.some((task) =>
        task.workers.some(
          (worker) =>
            (worker.data.state === "cancelling" || worker.data.state === "unknown") &&
            worker.provenance.session?.kind === "host" &&
            worker.provenance.session.handle === coordinator,
        ),
      )
    )
      return "recovery_required: a cancelled worker remains uncertain; repeat worker.cancel on the ended worker to confirm its stop, then retry";
    return null;
  };

  const vetoLaunch = async (event: V2ToolEvent): Promise<void> => {
    const coordinator = event.sessionID;
    const continuation = record(event.input).sessionID;
    if (continuation !== undefined) {
      // Continuation of an existing child: no worker assignment is prepared
      // or consumed, and the child must already be an exact direct child.
      const lead = await trustedLead(coordinator);
      if (!lead) throw new LaunchRefused(lineageDenial(await readSession(coordinator), root));
      const childID = sessionIDOf(continuation);
      const child = childID ? await readSession(childID) : null;
      if (!child || parentOf(child) !== coordinator)
        throw new LaunchRefused(unknownContinuation(event.input));
      const listed = new TaskStore(root).listTasks();
      const bound = listed.ok
        ? listed.data.filter((task) =>
            task.workers.some(
              (worker) =>
                worker.data.state === "running" &&
                worker.data.session?.kind === "host" &&
                worker.data.session.handle === childID &&
                workerCoordinatorFor(task, worker) === coordinator,
            ),
          ).length
        : 0;
      // A judge launched without an assignment (#1150) continues like any native child.
      const judged =
        childID !== null &&
        (judgeChildren.has(childID) ||
          (listed.ok && judgeRowOf(coordinator, childID, listed.data) !== undefined));
      if (bound !== 1 && ownsActiveTask(coordinator) && !judged) {
        const stopped = listed.ok
          ? listed.data.flatMap((task) =>
              task.workers
                .filter(
                  (worker) =>
                    worker.data.state === "stopped" &&
                    worker.data.session?.kind === "host" &&
                    worker.data.session.handle === childID &&
                    workerCoordinatorFor(task, worker) === coordinator,
                )
                .map((worker) => ({ task, worker })),
            )
          : [];
        const reported = stopped[0] ?? null;
        const dirty =
          reported && child.directory ? (worktreeTree(child.directory)?.dirty ?? null) : null;
        if (!reported || !holdsLiveState("stopped", dirty))
          throw new LaunchRefused(
            reported
              ? `delegation_lineage_denied: this worker already reported and holds no live state (no running process, no uncommitted changes); ${continueWith(reported.task.id, reported.worker.data.assignment, child.directory, root)}`
              : "delegation_lineage_denied: a continuation sessionID must name a running Workit worker; for another round of a review, launch a new workit-verifier or workit-reviewer subagent without a sessionID",
          );
      }
      return;
    }
    // Native subagent use outside Workit stays unmanaged: no slot, no veto,
    // only the direct-child lineage rule.
    if (!ownsActiveTask(coordinator)) {
      const lead = await trustedLead(coordinator);
      if (!lead) throw new LaunchRefused(lineageDenial(await readSession(coordinator), root));
      return;
    }
    await reconcilePending(coordinator);
    const veto = coordinatorVeto(coordinator);
    if (veto) throw new LaunchRefused(veto);
    const lead = await trustedLead(coordinator);
    if (!lead) throw new LaunchRefused(lineageDenial(await readSession(coordinator), root));
    // No await from here to the reservation: concurrent calls reserve in turn.
    const judge = judgeAgentOf(event.input) !== null;
    const prepared = prepareDispatch(coordinator, event.id, event.input, judge);
    if (prepared === "unmanaged" || prepared === "prepared") return;
    // A judge (workit-verifier, workit-reviewer) needs no slice assignment, as on Claude Code (#1150).
    if (judge && prepared === "unbound") return;
    if (prepared === "unsettled") throw new LaunchRefused(unsettledLaunch(coordinator));
    if (prepared === "unbound") throw new LaunchRefused(unboundLaunch(coordinator, event.input));
    throw new LaunchRefused(prepared.refused);
  };

  // A refused subagent launch is a hook denial (docs/specs/events-db.md#hook-denials);
  // any other exception still fails the launch but is not counted as one.
  const executeBefore = async (event: V2ToolEvent): Promise<void> => {
    if (event.tool !== "subagent") return;
    try {
      await vetoLaunch(event);
    } catch (error) {
      if (error instanceof LaunchRefused) spoolDenial("opencode", error.message);
      throw error;
    }
  };

  const executeAfter = async (event: V2ToolAfterEvent): Promise<void> => {
    if (event.tool !== "subagent") return;
    const coordinator = event.sessionID;
    const generation = dispatches.get(coordinator)?.get(event.id);
    let started = false;
    let terminalObserved = false;
    let terminalObservationRequired = false;
    let childSession: V2SessionInfo | null = null;
    if (event.status === "completed") {
      const metadata = record(event.result.metadata);
      const child = sessionIDOf(metadata.sessionID ?? metadata.sessionId);
      const output = contentText(event.result.content);
      const completedOutput = /<subagent\b[^>]*\bstate="completed"/.test(output);
      if (child) {
        if (generation && !childTakenElsewhere(coordinator, generation, child))
          generation.childID = child;
        childSession = await readSession(child);
        if (
          parentOf(childSession) === coordinator &&
          sameWorkspace(root, childSession?.directory)
        ) {
          directChildren.set(child, coordinator);
          // A judge no launch bound to a worker (#1150) continues as a native child.
          if (!generation && judgeAgentOf(event.input) !== null) {
            judgeChildren.add(child);
            registerJudge(coordinator, child);
          }
          const terminal = childSession?.outcome !== undefined || completedOutput;
          terminalObservationRequired = terminal;
          if (generation) started = commitDispatchStart(coordinator, generation, child, terminal);
        }
      }
      const completedChild =
        child &&
        (childSession?.outcome !== undefined || completedOutput) &&
        lifecycleBindings.has(child)
          ? child
          : null;
      if (completedChild) {
        const binding = lifecycleBindings.get(completedChild);
        if (binding) {
          const canReportCompletion =
            completedOutput &&
            childSession?.outcome !== "failed" &&
            childSession?.outcome !== "interrupted";
          if (canReportCompletion && generation)
            generation.completionReport = {
              outcome: "completed",
              summary: output.trim() || "Native worker completed.",
              evidenceIds: [],
              findingIds: [],
            };
          terminalObserved = canReportCompletion
            ? await observeLifecycle(
                completedChild,
                coordinator,
                "stopped",
                binding,
                false,
                generation?.completionReport ?? {
                  outcome: "completed",
                  summary: output.trim() || "Native worker completed.",
                  evidenceIds: [],
                  findingIds: [],
                },
              )
            : await observeLifecycle(completedChild, coordinator, "stopped", binding);
        }
      }
    }
    // V2's error/result shape does not prove that no child was created. Keep
    // the correlation until a verified child binds or the lead settles stop.
    if (
      generation &&
      (event.status === "error" || !started || (terminalObservationRequired && !terminalObserved))
    )
      return;
    if (generation) dropDispatch(coordinator, event.id);
  };

  /**
   * A created child binds the open launch it is for: the only open launch
   * still waiting for a child, or the one whose title the child carries
   * (OpenCode titles a subagent session with the call's description). With
   * several candidates and no telling title it waits for its call's result.
   */
  const bindCreatedSession = async (data: {
    sessionID: string;
    parentID: string;
    directory: string;
    title: string | null;
  }): Promise<void> => {
    if (!sameWorkspace(root, data.directory)) return;
    directChildren.set(data.sessionID, data.parentID);
    const waiting = pendingOf(data.parentID).filter((pending) => pending.childID === null);
    const titled =
      data.title === null ? [] : waiting.filter((pending) => pending.title === data.title);
    const live = titled.length === 1 ? titled[0] : waiting.length === 1 ? waiting[0] : undefined;
    if (live) {
      live.childID = data.sessionID;
      commitDispatchStart(data.parentID, live, data.sessionID);
    }
  };

  // OpenCode has no start or exit event: the first event this plugin sees
  // reaps orphans of dead sessions, once per interval per user (#328).
  let reaped = false;
  const handleEvent = async (event: V2Event): Promise<void> => {
    const type = event.type;
    if (typeof type !== "string") return;
    if (!reaped) {
      reaped = true;
      reapAtStart(root);
    }
    if (type === "session.created") {
      const data = record(event.data);
      const sessionID = sessionIDOf(data.sessionID);
      const parentID = sessionIDOf(data.parentID);
      const directory = record(data.location).directory;
      if (!sessionID || !parentID || typeof directory !== "string") return;
      const title = typeof data.title === "string" ? data.title : null;
      await bindCreatedSession({ sessionID, parentID, directory, title });
      return;
    }
    const terminal =
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted";
    if (type !== "session.execution.started" && !terminal && type !== "session.deleted") return;
    const sessionID = sessionIDOf(record(event.data).sessionID);
    if (!sessionID) return;
    const binding = lifecycleBindings.get(sessionID);
    if (type === "session.deleted") {
      const directory = event.location?.directory;
      if (typeof directory === "string" && !sameWorkspace(root, directory)) return;
      // A deleted session's registered processes stop, detached (#328).
      endSession({
        host: "opencode",
        session: sessionID,
        agentId: null,
        reason: "deleted",
        cwd: root,
      });
      // Sparse deletion carries no session facts; the persisted child binding
      // is the identity proof, and only deletion may skip a live read.
      await observeLifecycle(sessionID, binding?.parentID ?? "", "stopped", binding, true);
      return;
    }
    const state = type === "session.execution.started" ? "running" : "stopped";
    await observeLifecycle(sessionID, binding?.parentID ?? "", state, binding);
  };

  return {
    directChildren,
    executeBefore,
    executeAfter,
    handleEvent,
    pendingLaunch: (coordinator: string) => pendingOf(coordinator).length > 0,
  };
};
