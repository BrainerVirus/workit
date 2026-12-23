import {
  TaskStore,
  WorkitCore,
  newId,
  success,
  type TaskRecord,
  type WorkspaceRecord,
} from "@workit-dev/core/src/core";
import { mintBinding, parseBindingLine, repoIdentity } from "@workit-dev/core/src/core/lineage";
import {
  unquoted,
  worktreeLine,
  type WorkerBinding,
} from "@workit-dev/core/src/core/worker-binding";
import { childSessionId } from "@workit-dev/core/src/host-session";
import path from "node:path";
import { holdsLiveState, isUncertainWorker } from "@workit-dev/core/src/core/workers";
import { selectFanout } from "@workit-dev/core/src/fanout";
import { currentBranch, worktreeTree } from "@workit-dev/core/src/git/rev";
import { nativeWorkerFor, workerCoordinatorFor, type DirectChildren } from "../tools/workit";
import { sameWorkspace } from "../shared/session";
import { spoolDenial } from "@workit-dev/core/src/hooks/deny-spool";
import { endSession, reapAtStart } from "@workit-dev/core/src/hooks/teardown";
import { roleForAgentType } from "@workit-dev/core/src/core/role-models";
import {
  ambiguousLaunch,
  forTarget,
  launchTarget,
  matchBinding,
  matchLaunch,
  misplacedWorker,
  unknownWorker,
  WORKER_ROLE,
  workitWorktree,
  worktreeOf,
  type LaunchTarget,
} from "./launch-match";

/** V2 session facts the lifecycle binds to. `directory` is
 * `Session.Info.location.directory`; `outcome` is the terminal marker the host
 * records at `time.idle`. */
export type V2SessionInfo = {
  id: string;
  parentID?: string;
  directory?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  /** The agent the session runs as, when the host's lookup says it. */
  agent?: string;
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
 * In memory; one that works in a worktree is also written on its worker's row
 * (`LaunchHold`), so a reloaded plugin still holds the worktree and binds the
 * call's child. Any other worker stays `assigned` after a restart until the
 * lead launches, cancels or reassigns it. */
type PreparedDispatch = {
  taskId: string;
  workerId: string;
  callID: string;
  childID: string | null;
  /** The launch's `description`: OpenCode titles the child session with it. */
  title: string | null;
  /** The agent the launch asked for; null when it is not known. */
  agent: string | null;
  /** Persisted on the worker when its child starts (#1205); none when the store has no repository identity. */
  binding: WorkerBinding | null;
  /** The worktree an implementer works in, recorded on its row when its child starts. */
  worktree: string | null;
  /** Workit assigned this worker for the launch itself, so a failed launch stops it. */
  auto: boolean;
  /** When the call was let through (epoch ms). */
  at: number;
  completionReport?: { outcome: "completed"; summary: string; evidenceIds: []; findingIds: [] };
};

/** A finished child the lead continues by its sessionID: its worker, reopened for one more round. */
type Continuation = {
  taskId: string;
  workerId: string;
  childID: string;
  /** The last round's report, put back when the continuation never started. */
  report: TaskRecord["workers"][number]["data"]["report"];
  started: boolean;
};

/** How long a launch that shows no child and no result keeps its worktree. */
const LAUNCH_HOLD_MINUTES = 10;
const holdIsOver = (at: number): boolean => Date.now() - at > LAUNCH_HOLD_MINUTES * 60_000;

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

/** The shipped agent whose finished child Workit may assign a worker to. */
const IMPLEMENTER_AGENT = "workit-implementer";

/** The shipped judge agents (agents.ts): a launch of one needs no slice assignment (#1150). */
const JUDGE_AGENTS = new Set(["workit-verifier", "workit-reviewer", "workit-decider"]);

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

/** The lines that open a brief or its pointer: they name the work, they do not describe it. */
const HEADER_LINE = /^[ \t]*(?:WORKTREE|WORKER|BINDING|TIER|TIMEBOX|MODE):/u;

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
          .find((line) => line.trim() && !HEADER_LINE.test(line))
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

/** The agent a worker's child runs as when nothing says it: the one its role is launched with. */
const ROLE_AGENT: Record<string, string> = {
  implementer: IMPLEMENTER_AGENT,
  reviewer: "workit-verifier",
  investigator: "explore",
};

/**
 * The `subagent` call that continues child `childID`, complete: OpenCode
 * requires `agent`, `description` and `prompt` on a continuation too, and
 * switches the child to another agent when `agent` is not its own.
 */
const continueCall = (childID: string, agent: string): string =>
  `subagent ${JSON.stringify({ sessionID: childID, agent, description: "Next round", prompt: "<the next round's work>" })}`;

/** Why a judge is not continued as `asked`, with the call for each thing the lead may want. */
const judgeStays = (childID: string, agent: string | null, asked: string): string =>
  `delegation_lineage_denied: this child is a judge (${agent ?? "its launch says so"}) and never becomes ${asked}: it does not change the work it judged; for another round of it: ${continueCall(childID, agent ?? ROLE_AGENT.reviewer)}; to have the work changed, launch a new workit-implementer subagent without a sessionID, with "WORKTREE: <the worktree>" as the prompt's first line`;

/**
 * Why a child no worker row covers cannot be continued, with the next call:
 * for the role asked for, or for `agent`, what the child itself runs as (null:
 * the host does not say, so it may be a judge and is never made an implementer).
 */
const unassignedContinuation = (input: unknown, agent: string | null): string => {
  const { role } = launchAssignment(agent === null ? input : { ...record(input), agent });
  const next =
    role === "implementer" && agent !== IMPLEMENTER_AGENT
      ? `${agent === null ? "Workit cannot see which agent it runs as" : `it runs as ${agent}`}, so it does not become an implementer; launch a new workit-implementer subagent without a sessionID, with \`WORKTREE: <the worktree>\` as the prompt's first line (for a review, a new workit-verifier or workit-reviewer)`
      : role === "reviewer"
        ? "for another round of a review or decision, launch a new workit-verifier, workit-reviewer or workit-decider subagent without a sessionID"
        : role === "implementer"
          ? "for another round of an implementer, repeat this same call with `WORKTREE: <its worktree>` (the line `workit fanout worktree create <slice>` prints) as the prompt's first line: Workit then assigns it a worker there"
          : "to go on with this work, launch a new subagent without a sessionID and give it what the finished one reported";
  return `delegation_lineage_denied: a continuation sessionID must name a running Workit worker or a finished implementer, and this child has no worker assignment; ${next}`;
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
  // OpenCode requires these three; a launch that left one out gets it here.
  const whole = { agent: "general", description: "New worker", prompt: "<its work>", ...rest };
  const retry = Object.fromEntries(
    Object.entries(whole).map(([key, value]) => [
      key,
      typeof value === "string" && value.length > RETRY_FIELD
        ? `${value.slice(0, RETRY_FIELD)}… (unchanged)`
        : value,
    ]),
  );
  return `delegation_lineage_denied: a continuation sessionID must name an existing direct child of the coordinator, and ${JSON.stringify(sessionID)} names none (a sessionID only continues a subagent this session launched; never invent one). To start a new worker, omit sessionID and launch again with the rest unchanged: subagent ${JSON.stringify(retry)}`;
};

/** The row records `worktree` once, in its scope description, so a restarted plugin still knows who holds it. */
const recordWorktree = (
  entry: TaskRecord["workers"][number],
  worktree: string | null,
): TaskRecord["workers"][number] => {
  if (worktree === null || worktreeOf(entry) !== null) return entry;
  const { assignment } = entry.data;
  const description = [assignment.scope.description, worktreeLine(worktree)]
    .filter(Boolean)
    .join("\n");
  return {
    ...entry,
    data: {
      ...entry.data,
      assignment: { ...assignment, scope: { ...assignment.scope, description } },
    },
  };
};

/** A launch written on its worker's row while no child is known: its call, when, who assigned it, and where. */
type LaunchHold = { callID: string; at: number; auto: boolean; worktree: string };

const HOLD_LINE = /^LAUNCHING: (\S+) (\d+) (auto|lead) (.+)$/mu;

const holdOf = (entry: TaskRecord["workers"][number]): LaunchHold | null => {
  const match = HOLD_LINE.exec(entry.data.assignment.scope.description);
  return match === null
    ? null
    : { callID: match[1], at: Number(match[2]), auto: match[3] === "auto", worktree: match[4] };
};

/** `entry` with `hold` as its one launch line; null takes the line away. */
const withHold = (
  entry: TaskRecord["workers"][number],
  hold: LaunchHold | null,
): TaskRecord["workers"][number] => {
  const { assignment } = entry.data;
  const description = [
    ...assignment.scope.description.split("\n").filter((line) => !HOLD_LINE.test(line)),
    ...(hold
      ? [`LAUNCHING: ${hold.callID} ${hold.at} ${hold.auto ? "auto" : "lead"} ${hold.worktree}`]
      : []),
  ]
    .join("\n")
    .trim();
  return description === assignment.scope.description
    ? entry
    : {
        ...entry,
        data: {
          ...entry.data,
          assignment: { ...assignment, scope: { ...assignment.scope, description } },
        },
      };
};

/** Whether `entry` waits for the child of a launch that still holds its worktree. */
const isLaunching = (entry: TaskRecord["workers"][number]): boolean => {
  const hold = entry.data.state === "assigned" ? holdOf(entry) : null;
  return hold !== null && !holdIsOver(hold.at);
};

const handleOf = (entry: TaskRecord["workers"][number]): string | null =>
  entry.data.session?.kind === "host" ? entry.data.session.handle : null;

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
  /** The worktree of a child launched before this branch had a task: a continuation assigns it there. */
  const unmanagedWorktrees = new Map<string, string>();
  /** What each child was launched as, for a host lookup that does not say it. */
  const childAgents = new Map<string, string>();
  /** Running children the lead sent more work: their next run is that work, not a stray start. */
  const followUps = new Set<string>();
  /** Launches OpenCode reported failed, by coordinator: their child may still appear. */
  const failedLaunches = new Map<string, PreparedDispatch[]>();
  /** Reopened workers by the `subagent` call that continues them. */
  const continuations = new Map<string, Continuation>();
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
  /** A launch nothing was heard of for so long that it no longer holds its worktree. */
  const lapsed = (pending: PreparedDispatch): boolean =>
    pending.worktree !== null && pending.childID === null && holdIsOver(pending.at);
  const failedOf = (coordinator: string): PreparedDispatch[] =>
    (failedLaunches.get(coordinator) ?? []).filter((pending) => !holdIsOver(pending.at));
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

  /** The call that continues `entry`'s child as the agent it runs as. */
  const continueWorker = (entry: TaskRecord["workers"][number]): string => {
    const child = handleOf(entry) ?? "ses_<its id>";
    return continueCall(child, childAgents.get(child) ?? ROLE_AGENT[entry.data.assignment.role]);
  };

  /** The coordinator's running workers, each with the call that continues it. */
  const runningWorkers = (coordinator: string): string => {
    const listed = new TaskStore(root).listTasks();
    const running = (listed.ok ? listed.data : []).flatMap((task) =>
      task.status === "active"
        ? task.workers.filter(
            (entry) =>
              entry.data.state === "running" && workerCoordinatorFor(task, entry) === coordinator,
          )
        : [],
    );
    return running.length === 0
      ? ""
      : `. Already running (no new launch takes one; continue it instead): ${running
          .map(
            (entry) =>
              `worker ${entry.id} (${entry.data.assignment.objective}) with ${continueWorker(entry)}`,
          )
          .join("; ")}`;
  };

  /** An implementer launch needs no assign call once its prompt names a Workit worktree. */
  const implementerHint = (input: unknown): string => {
    if (launchAssignment(input).role !== "implementer") return "";
    const create = launchTarget(root, input).create ?? "workit fanout worktree create <slice>";
    return `; or, for an implementer, no assign call: run \`${create}\` and launch with the prompt it prints`;
  };

  /** The live implementer, or its launch still open, that works in `worktree`; null when it is free. */
  const holderOf = (
    tasks: TaskRecord[],
    worktree: string,
    except: string | null = null,
  ): (Candidate & { launching: boolean }) | null => {
    const launching = new Set(
      [...dispatches.values()].flatMap((open) =>
        [...open.values()]
          .filter((pending) => pending.worktree === worktree && !lapsed(pending))
          .map((pending) => pending.workerId),
      ),
    );
    for (const task of tasks)
      for (const entry of task.workers) {
        if (task.status === "closed" || entry.id === except) continue;
        // Every other role only reads there.
        if (entry.data.assignment.role !== "implementer") continue;
        const launched = isLaunching(entry) && holdOf(entry)?.worktree === worktree;
        if (launched || (launching.has(entry.id) && entry.data.state !== "stopped"))
          return { task, entry, launching: true };
        if (isUncertainWorker(entry.data.state) && worktreeOf(entry) === worktree)
          return { task, entry, launching: false };
      }
    return null;
  };

  /** Two workers never share a worktree: who holds it, and the call that goes on. */
  const heldWorktree = (
    coordinator: string,
    worktree: string,
    { task, entry, launching }: Candidate & { launching: boolean },
  ): string => {
    const cancel = `workit_worker ${JSON.stringify({ action: "cancel", taskId: task.id, workerId: entry.id, reason: launching ? "launch not observed" : "its run ended" })}`;
    const lead = workerCoordinatorFor(task, entry);
    const next = launching
      ? `wait for that launch to settle (one that never does lets go after ${LAUNCH_HOLD_MINUTES} minutes)`
      : lead !== coordinator
        ? `that worker belongs to another lead (session ${lead ?? "unknown"}), so give this work its own worktree: \`workit fanout worktree create <slice>\``
        : `to give it more work, continue it: ${continueWorker(entry)}`;
    return `recovery_required: worktree ${worktree} is held by worker ${entry.id} (${entry.data.assignment.objective}), which is ${launching ? "already being launched by another subagent call" : entry.data.state}; ${next}; if that worker is gone, ${cancel}, then launch again unchanged`;
  };

  /**
   * Assigns the worker a launch on `target` is for: from its planned
   * slice, else from the launch's own description. Its scope is the task's,
   * as for an assign call that names none, and records the worktree.
   */
  const assignTarget = (
    coordinator: string,
    taskId: string,
    input: unknown,
    target: LaunchTarget,
  ): Candidate | { refused: string } => {
    const store = new TaskStore(root);
    const task = store.readTask(taskId);
    const { slice, worktree } = target;
    const described = launchAssignment(input);
    const goal = slice?.goal.split("\n")[0].trim();
    const objective = slice ? `${slice.id}: ${goal || described.objective}` : described.objective;
    const assignment = { ...described, objective: objective.slice(0, 200) };
    const refused = (error: string) => ({
      refused: `recovery_required: Workit could not assign the worker for ${worktree}: ${error}; assign it, then launch again unchanged: ${assignCall(taskId, assignment)}`,
    });
    if (!task.ok) return refused(task.error);
    const { paths, exclusions } = task.data.intent.data.scope;
    const assigned = new WorkitCore(store, {
      root,
      caller: { host: "opencode", actor: coordinator },
      capabilities: [],
      constraints: [],
      now,
    }).worker({
      schemaVersion: 1,
      action: "assign",
      taskId,
      assignment: {
        ...assignment,
        scope: { description: worktreeLine(worktree), paths, exclusions },
        decisionIds: [],
        requirementIds: [],
        candidateId: null,
      },
    });
    return assigned.ok ? { task: task.data, entry: assigned.data } : refused(assigned.error);
  };

  /** The binding a worker's row carries once its child runs; null when the store has no identity. */
  const mintFor = (store: TaskStore, coordinator: string, { task, entry }: Candidate) => {
    const repo = repoOf(store);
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
    return minted?.ok ? minted.data : null;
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
        : `recovery_required: no assigned Workit worker is attributable to this coordinator on the current branch's task (worker assignments are branch-scoped: they follow the task of the branch checked out when the launch happens); assign one on this branch's task, then launch again: ${assignCall(current, launchAssignment(input))} (a workit-verifier, workit-reviewer or workit-decider launch needs none)${implementerHint(input)}${runningWorkers(coordinator)}`;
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

  /** A `WORKER:` name that is neither this worktree's slice nor a known worker: who it could be. */
  const unknownLaunch = (
    coordinator: string,
    name: string,
    target: LaunchTarget,
    free: Candidate[],
  ): string => {
    const assigned = free.map(
      ({ entry }) =>
        `\`WORKER: ${entry.id}\` for ${entry.data.assignment.role}: ${entry.data.assignment.objective}`,
    );
    return `recovery_required: this launch's \`WORKER: ${name}\` names no free worker of this coordinator and not the slice of ${target.worktree}; launch again with \`WORKER: ${target.slice?.id ?? path.basename(target.worktree)}\` and Workit assigns the worker${assigned.length > 0 ? `, or with the line of the assigned worker it is for: ${assigned.join("; ")}` : ""}${runningWorkers(coordinator)}`;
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
    const reserved = new Set([
      ...pendingOf(coordinator).map((pending) => pending.workerId),
      ...eligible.filter(({ entry }) => isLaunching(entry)).map(({ entry }) => entry.id),
    ]);
    // What an implementer or investigator launch works on; a judge only reads its worktree.
    const { role } = launchAssignment(input);
    const target =
      judge || role === "reviewer"
        ? null
        : launchTarget(
            root,
            input,
            parseBindingLine(unquoted(String(fields?.prompt ?? "")))?.workerId ?? null,
          ).target;
    const worktree = role === "implementer" ? (target?.worktree ?? null) : null;
    if (worktree !== null) {
      const holder = holderOf(listed.data, worktree);
      if (holder) return { refused: heldWorktree(coordinator, worktree, holder) };
    }
    const misplaced = target && misplacedWorker(input, target, eligible);
    if (misplaced)
      return {
        refused: `recovery_required: this launch names worker ${misplaced.workerId}, which is assigned to worktree ${misplaced.recorded}, but its WORKTREE is ${target.worktree}; launch it with \`WORKTREE: ${misplaced.recorded}\`, or for ${target.worktree} with \`WORKER: ${target.slice?.id ?? path.basename(target.worktree)}\``,
      };
    // A judge binds only a reviewer assignment, or the worker its prompt names
    // (#1150); a decider is no review, so it binds only the latter.
    const decider = record(input).agent === "workit-decider";
    const text = judge ? JSON.stringify(input ?? null) : "";
    let here = eligible.filter(
      (item) =>
        item.task.id === current &&
        (!judge ||
          (!decider && item.entry.data.assignment.role === "reviewer") ||
          text.includes(item.entry.id)),
    );
    if (here.length === 0 && current !== null && !judge) {
      const others = eligible.filter((item) => item.task.id !== current);
      const stale = target ? forTarget(input, target, role, others) : others;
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
    if (current === null || (here.length === 0 && !target)) return "unbound";
    const unreserved = here.filter(({ entry }) => !reserved.has(entry.id));
    const free = target ? forTarget(input, target, role, unreserved) : unreserved;
    const taken = [
      ...reserved,
      ...eligible.filter((item) => item.task.id !== current).map(({ entry }) => entry.id),
    ];
    if (free.length === 0 && !target) return "unsettled";
    const matched = carried
      ? matchBinding(
          carried.workerId,
          free,
          taken,
          here.filter(({ entry }) => reserved.has(entry.id)),
        )
      : matchLaunch(input, free, taken);
    let match = matched;
    let auto = false;
    if (target && free.length === 0 && matched?.kind !== "named_elsewhere") {
      if (role !== "implementer") return "unbound";
      if (carried && carried.taskKey !== null && carried.taskKey !== current)
        return { refused: staleBinding(carried, current) };
      const mine = managed.flatMap((task) =>
        task.workers.filter((entry) => workerCoordinatorFor(task, entry) === coordinator),
      );
      const unknown = unknownWorker(
        input,
        target,
        mine.filter(({ data }) => data.state === "stopped").map(({ id }) => id),
      );
      if (unknown !== null)
        return { refused: unknownLaunch(coordinator, unknown, target, unreserved) };
      const made = assignTarget(coordinator, current, input, target);
      if ("refused" in made) return made;
      match = { kind: "bound", item: made };
      auto = true;
    }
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
    let title = typeof fields?.description === "string" ? fields.description : null;
    // OpenCode titles the child with the description; two open launches with
    // one title (or a failed one whose child may still appear) could not be
    // told apart at session.created, so this one gets its worker's id appended
    // (in place: the host runs the tool with it).
    const titles = new Set(
      [...pendingOf(coordinator), ...failedOf(coordinator)].map((pending) => pending.title),
    );
    if (fields && title !== null && titles.has(title)) {
      const described = title;
      title = `${described} [${entry.id}]`;
      for (let n = 2; titles.has(title); n += 1) title = `${described} [${entry.id} ${n}]`;
      fields.description = title;
    }
    const open = dispatches.get(coordinator) ?? new Map<string, PreparedDispatch>();
    const at = Date.now();
    auto ||= holdOf(entry)?.auto ?? false;
    if (
      worktree !== null &&
      !changeWorker(task.id, entry.id, (row) => withHold(row, { callID, at, auto, worktree }))
    )
      return {
        refused: `recovery_required: Workit could not record the launch of worker ${entry.id} (its task changed meanwhile); launch again unchanged`,
      };
    open.set(callID, {
      taskId: task.id,
      workerId: entry.id,
      callID,
      childID: null,
      title,
      agent: typeof fields?.agent === "string" ? fields.agent : null,
      // The line's slice id and lead are replaced by the worker and coordinator the launch binds.
      binding: mintFor(store, coordinator, match.item),
      worktree,
      auto,
      at,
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

  /** `changeTask` for worker `workerId`'s row; `change` returns the same row to leave it. */
  const changeWorker = (
    taskId: string,
    workerId: string,
    change: (row: TaskRecord["workers"][number]) => TaskRecord["workers"][number],
  ): boolean =>
    changeTask(taskId, (task) => {
      const row = task.workers.find((entry) => entry.id === workerId);
      const next = row && change(row);
      return next === row
        ? null
        : { ...task, workers: task.workers.map((entry) => (entry === row ? next! : entry)) };
    });

  /** A started worker keeps its binding in the ledger, so a restarted plugin still resolves its child (#1205). */
  const persistBinding = (pending: PreparedDispatch): void => {
    const { binding, worktree, workerId } = pending;
    changeWorker(pending.taskId, workerId, (row) => {
      const kept = recordWorktree(withHold(row, null), worktree);
      return binding !== null && !kept.data.binding
        ? { ...kept, data: { ...kept.data, binding } }
        : kept;
    });
  };

  /**
   * A launch OpenCode failed before any child was seen lets go at once: a
   * worker Workit assigned for it is stopped, one the lead assigned is as it
   * was. It is remembered, since its child may still appear.
   */
  const releaseLaunch = (coordinator: string, pending: PreparedDispatch): void => {
    dropDispatch(coordinator, pending.callID);
    changeWorker(pending.taskId, pending.workerId, (row) => {
      if (row.data.state !== "assigned") return row;
      const kept = withHold(row, null);
      return pending.auto ? { ...kept, data: { ...kept.data, state: "stopped" as const } } : kept;
    });
    failedLaunches.set(coordinator, [...failedOf(coordinator), { ...pending, at: Date.now() }]);
  };

  /**
   * The child of a launch that was reported failed: it is that launch's
   * worker while nothing took its place. Else it stays without a worker, so
   * Workit's tools refuse it; this adapter has no way to end its session.
   */
  const settleLateChild = (coordinator: string, late: PreparedDispatch, childID: string): void => {
    failedLaunches.set(
      coordinator,
      failedOf(coordinator).filter((pending) => pending !== late),
    );
    const listed = new TaskStore(root).listTasks();
    const taken =
      !listed.ok ||
      pendingOf(coordinator).some((pending) => pending.workerId === late.workerId) ||
      (late.worktree !== null && holderOf(listed.data, late.worktree) !== null);
    if (taken) return;
    if (late.auto)
      changeWorker(late.taskId, late.workerId, (row) =>
        row.data.state === "stopped" && row.data.session === null
          ? { ...row, data: { ...row.data, state: "assigned" as const } }
          : row,
      );
    commitDispatchStart(coordinator, late, childID);
  };

  /** The launch of call `callID` a plugin that has since reloaded let through, from its worker's row. */
  const heldLaunch = (coordinator: string, callID: string): PreparedDispatch | undefined => {
    const store = new TaskStore(root);
    const listed = store.listTasks();
    for (const task of listed.ok ? listed.data : [])
      for (const entry of task.status === "active" ? task.workers : []) {
        const hold = entry.data.state === "assigned" ? holdOf(entry) : null;
        const lead = entry.provenance.session;
        if (hold?.callID === callID && lead?.kind === "host" && lead.handle === coordinator)
          return {
            taskId: task.id,
            workerId: entry.id,
            callID,
            childID: null,
            title: null,
            agent: null,
            binding: mintFor(store, coordinator, { task, entry }),
            worktree: hold.worktree,
            auto: hold.auto,
            at: hold.at,
          };
      }
    return undefined;
  };

  /** Puts a stopped worker back to running for its child's next round; false when it could not. */
  const reopenWorker = (
    coordinator: string,
    { task: { id: taskId }, entry: stopped }: Candidate,
    worktree: string | null,
  ): boolean => {
    const store = new TaskStore(root);
    let reopened = false;
    const written = changeTask(taskId, (task, recordedAt) => {
      const row = task.workers.find((entry) => entry.id === stopped.id);
      reopened = row?.data.state === "running";
      if (task.status !== "active" || row?.data.state !== "stopped") return null;
      const kept = recordWorktree(row, worktree);
      const binding = row.data.binding ?? mintFor(store, coordinator, { task, entry: row });
      reopened = true;
      const next = {
        ...kept,
        recordedAt,
        data: {
          ...kept.data,
          state: "running" as const,
          report: null,
          ...(binding ? { binding } : {}),
        },
      };
      return { ...task, workers: task.workers.map((entry) => (entry === row ? next : entry)) };
    });
    return written && reopened;
  };

  /** A continuation that failed before its child ran again: the worker is stopped as it was. */
  const undoContinuation = ({ taskId, workerId, report }: Continuation): void => {
    changeTask(taskId, (task) =>
      task.workers.some((entry) => entry.id === workerId && entry.data.state === "running")
        ? {
            ...task,
            workers: task.workers.map((entry) =>
              entry.id === workerId
                ? {
                    ...entry,
                    data: {
                      ...entry.data,
                      state: "stopped" as const,
                      report: entry.data.report ?? report,
                    },
                  }
                : entry,
            ),
          }
        : null,
    );
  };

  /**
   * The persisted judge rows of `child` launched by `coordinator`, by its
   * `<lead>:<child>` handle alone: a report leaves the row without its
   * binding, and the child is a judge on a closed task too.
   */
  const judgeRowsOf = (coordinator: string, child: string, tasks: TaskRecord[]) => {
    const actor = childSessionId(coordinator, child);
    return tasks.flatMap((task) =>
      task.workers
        .filter((entry) => entry.data.assignment.role === "reviewer" && handleOf(entry) === actor)
        .map((entry) => ({ task, entry })),
    );
  };

  const isJudge = (coordinator: string, child: string): boolean => {
    if (judgeChildren.has(child)) return true;
    const listed = new TaskStore(root).listTasks();
    return listed.ok && judgeRowsOf(coordinator, child, listed.data).length > 0;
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
    // A row that lost its binding to a report cannot take the next round's.
    const bound = judgeRowsOf(coordinator, child, listed.data).some(
      ({ task, entry }) => task.status === "active" && entry.data.binding?.lead === coordinator,
    );
    if (bound) return;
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
    // Its hold ran out before it started: another worker may be there by now.
    if (pending.worktree !== null && holdIsOver(pending.at)) {
      const listed = new TaskStore(root).listTasks();
      if (!listed.ok) return false;
      if (holderOf(listed.data, pending.worktree, pending.workerId) !== null) {
        releaseLaunch(coordinator, pending);
        return false;
      }
    }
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
    // A refusal names the running children with the agent each runs as now.
    const listed = new TaskStore(root).listTasks();
    const children = (listed.ok ? listed.data : []).flatMap((task) =>
      task.workers
        .filter(
          (entry) =>
            isUncertainWorker(entry.data.state) &&
            workerCoordinatorFor(task, entry) === coordinator,
        )
        .flatMap((entry) => handleOf(entry) ?? []),
    );
    for (const child of await Promise.all(children.map(readSession)))
      if (child?.agent) childAgents.set(child.id, child.agent);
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
    if (lapsed(pending)) dropDispatch(coordinator, pending.callID);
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

  /**
   * Lets the lead continue a child whose run ended: a finished
   * implementer or investigator runs again as the same worker on the same
   * worktree; a child no row covers (launched before this branch had a task)
   * is assigned one on the worktree its launch or this prompt names. Throws
   * the refusal otherwise. Synchronous, so two calls never take one worktree.
   */
  const continueStopped = (coordinator: string, event: V2ToolEvent, child: V2SessionInfo): void => {
    const store = new TaskStore(root);
    const listed = store.listTasks();
    if (!listed.ok) throw new LaunchRefused(`recovery_required: ${listed.error}`);
    const rows = listed.data
      .flatMap((task) => task.workers.map((entry) => ({ task, entry })))
      .filter(
        ({ task, entry }) =>
          handleOf(entry) === child.id && workerCoordinatorFor(task, entry) === coordinator,
      );
    const active = rows.filter(({ task }) => task.status === "active");
    if (active.some(({ entry }) => entry.data.state === "running")) return;
    const unsettled = active.find(({ entry }) => entry.data.state !== "stopped");
    if (unsettled)
      throw new LaunchRefused(
        `recovery_required: worker ${unsettled.entry.id} of this child is ${unsettled.entry.data.state}; workit_worker ${JSON.stringify({ action: "cancel", taskId: unsettled.task.id, workerId: unsettled.entry.id, reason: "its run ended" })}, then launch again unchanged`,
      );
    const judged = active.find(({ entry }) => entry.data.assignment.role === "reviewer");
    if (judged) {
      const dirty = child.directory ? (worktreeTree(child.directory)?.dirty ?? null) : null;
      if (holdsLiveState("stopped", dirty)) return;
      throw new LaunchRefused(
        `delegation_lineage_denied: this worker already reported and holds no live state (no running process, no uncommitted changes); ${continueWith(judged.task.id, judged.entry.data.assignment, child.directory, root)}`,
      );
    }
    const last = active.at(-1) ?? null;
    const named = launchTarget(root, event.input).target;
    const known = (last ?? rows.at(-1)) ? worktreeOf((last ?? rows.at(-1)!).entry) : null;
    const recorded = known ?? unmanagedWorktrees.get(child.id) ?? null;
    if (recorded !== null && named !== null && named.worktree !== recorded)
      throw new LaunchRefused(
        `delegation_lineage_denied: this child works in ${recorded}, but the prompt names ${named.worktree}; drop that WORKTREE: line to continue it there, or launch a new workit-implementer without a sessionID for the other worktree`,
      );
    if (recorded !== null && workitWorktree(root, recorded) !== recorded)
      throw new LaunchRefused(
        `delegation_lineage_denied: this worker's worktree ${recorded} is gone (removed, or its path is no Workit worktree of this repository any more), so it cannot continue; run \`workit fanout worktree create ${path.basename(recorded)}\`, then launch a new workit-implementer without a sessionID with the prompt it prints`,
      );
    const reads = last !== null && last.entry.data.assignment.role !== "implementer";
    const worktree = reads ? null : (recorded ?? named?.worktree ?? null);
    if (worktree !== null) {
      const holder = holderOf(listed.data, worktree, last?.entry.id);
      if (holder) throw new LaunchRefused(heldWorktree(coordinator, worktree, holder));
    }
    directChildren.set(child.id, coordinator);
    const continued = last
      ? reopenedWorker(coordinator, last, worktree)
      : adoptedWorker(coordinator, event, child, worktree);
    lifecycleBindings.set(child.id, {
      parentID: coordinator,
      taskId: continued.taskId,
      workerId: continued.workerId,
    });
    continuations.set(event.id, { ...continued, childID: child.id, started: false });
  };

  type Continued = Pick<Continuation, "taskId" | "workerId" | "report">;

  const reopenedWorker = (
    coordinator: string,
    last: Candidate,
    worktree: string | null,
  ): Continued => {
    if (!reopenWorker(coordinator, last, worktree))
      throw new LaunchRefused(
        `recovery_required: worker ${last.entry.id} could not be reopened (its task changed meanwhile); launch again unchanged`,
      );
    return { taskId: last.task.id, workerId: last.entry.id, report: last.entry.data.report };
  };

  const adoptedWorker = (
    coordinator: string,
    event: V2ToolEvent,
    child: V2SessionInfo,
    worktree: string | null,
  ): Continued => {
    const store = new TaskStore(root);
    const current = currentTaskId(store);
    // Only what is known to run as an implementer becomes one: a judge never does.
    const agent = child.agent ?? childAgents.get(child.id) ?? null;
    if (
      worktree === null ||
      agent !== IMPLEMENTER_AGENT ||
      launchAssignment(event.input).role !== "implementer"
    )
      throw new LaunchRefused(
        unassignedContinuation(
          event.input,
          // An implementer continued as something else is told about what was asked for.
          agent === IMPLEMENTER_AGENT ? (judgeAgentOf(event.input) ?? agent) : agent,
        ),
      );
    if (current === null) throw new LaunchRefused(unboundLaunch(coordinator, event.input));
    // The row's own words: the target's slice when a plan holds the worktree.
    const target = launchTarget(root, { prompt: worktreeLine(worktree) }).target;
    if (target === null) throw new LaunchRefused(unassignedContinuation(event.input, agent));
    const made = assignTarget(coordinator, current, event.input, target);
    if ("refused" in made) throw new LaunchRefused(made.refused);
    const pending: PreparedDispatch = {
      taskId: made.task.id,
      workerId: made.entry.id,
      callID: event.id,
      childID: null,
      title: null,
      agent,
      binding: mintFor(store, coordinator, made),
      worktree,
      auto: true,
      at: Date.now(),
    };
    if (!commitDispatchStart(coordinator, pending, child.id))
      throw new LaunchRefused(
        `recovery_required: worker ${made.entry.id} was assigned, but this child could not start as it; launch a new workit-implementer without a sessionID with \`WORKER: ${made.entry.id}\` and this prompt`,
      );
    return { taskId: made.task.id, workerId: made.entry.id, report: null };
  };

  /** The refusal of an implementer launch on a worktree a live worker holds, or null. */
  const heldTarget = (coordinator: string, input: unknown): string | null => {
    if (judgeAgentOf(input) !== null || launchAssignment(input).role !== "implementer") return null;
    const worktree = launchTarget(root, input).target?.worktree;
    const listed = new TaskStore(root).listTasks();
    const holder = worktree && listed.ok ? holderOf(listed.data, worktree) : null;
    return worktree && holder ? heldWorktree(coordinator, worktree, holder) : null;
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
      const asked = record(event.input).agent;
      const runsAs = child.agent ?? childAgents.get(child.id) ?? null;
      if (
        typeof asked === "string" &&
        !JUDGE_AGENTS.has(asked) &&
        ((runsAs !== null && JUDGE_AGENTS.has(runsAs)) || isJudge(coordinator, child.id))
      )
        throw new LaunchRefused(judgeStays(child.id, runsAs, asked));
      // A judge launched without an assignment (#1150) continues like any native child.
      if (bound === 1) followUps.add(child.id);
      if (bound === 1 || isJudge(coordinator, child.id) || !ownsActiveTask(coordinator)) return;
      await reconcilePending(coordinator);
      continueStopped(coordinator, event, child);
      return;
    }
    // Native subagent use outside Workit stays unmanaged: no slot, no veto,
    // only the direct-child lineage rule and the worktrees live workers hold.
    if (!ownsActiveTask(coordinator)) {
      const lead = await trustedLead(coordinator);
      if (!lead) throw new LaunchRefused(lineageDenial(await readSession(coordinator), root));
      const held = heldTarget(coordinator, event.input);
      if (held !== null) throw new LaunchRefused(held);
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
    // A judge (workit-verifier, workit-reviewer, workit-decider) needs no slice assignment, as on Claude Code (#1150).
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
    const generation =
      dispatches.get(coordinator)?.get(event.id) ?? heldLaunch(coordinator, event.id);
    const resumed = continuations.get(event.id);
    continuations.delete(event.id);
    if (resumed && event.status === "error" && !resumed.started) undoContinuation(resumed);
    if (event.status === "error") followUps.delete(String(record(event.input).sessionID));
    // While a continued child runs, its session still shows the last run's
    // outcome: only this call's output or the run's own event ends it.
    const continues = record(event.input).sessionID !== undefined;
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
          const { agent } = record(event.input);
          if (!continues && typeof agent === "string") childAgents.set(child, agent);
          // A judge no launch bound to a worker (#1150) continues as a native child.
          const judge = continues
            ? isJudge(coordinator, child)
            : judgeAgentOf(event.input) !== null;
          if (!generation && judge) {
            judgeChildren.add(child);
            registerJudge(coordinator, child);
          }
          const target = generation || continues ? null : launchTarget(root, event.input).target;
          if (target) unmanagedWorktrees.set(child, target.worktree);
          const terminal = childSession?.outcome !== undefined || completedOutput;
          terminalObservationRequired = terminal;
          if (generation) started = commitDispatchStart(coordinator, generation, child, terminal);
        }
      }
      const completedChild =
        child &&
        ((!continues && childSession?.outcome !== undefined) || completedOutput) &&
        lifecycleBindings.has(child)
          ? child
          : null;
      if (completedChild) {
        const binding = lifecycleBindings.get(completedChild);
        if (binding) {
          const canReportCompletion =
            completedOutput &&
            (continues ||
              (childSession?.outcome !== "failed" && childSession?.outcome !== "interrupted"));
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
    if (generation && event.status === "error" && generation.childID === null) {
      releaseLaunch(coordinator, generation);
      return;
    }
    // A result that names no child, or one not verified yet, proves nothing:
    // keep the correlation until a child binds or the lead settles stop.
    if (
      generation &&
      (event.status === "error" || !started || (terminalObservationRequired && !terminalObserved))
    )
      return;
    if (generation) dropDispatch(coordinator, event.id);
  };

  /**
   * A created child binds the open launch it is for: the one whose title it
   * carries (OpenCode titles a subagent session with the call's description),
   * or, when one of the two has no title, the only one still waiting for a
   * child. A judge never binds another agent's launch, nor another agent's
   * child a judge's. With no telling match it waits for its call's result.
   */
  const bindCreatedSession = async (data: {
    sessionID: string;
    parentID: string;
    directory: string;
    title: string | null;
    agent: string | null;
  }): Promise<void> => {
    const { sessionID, parentID, title } = data;
    if (!sameWorkspace(root, data.directory)) return;
    directChildren.set(sessionID, parentID);
    const agent = data.agent ?? (await readSession(sessionID))?.agent ?? null;
    if (agent !== null) childAgents.set(sessionID, agent);
    const failed = failedOf(parentID);
    const open = [...pendingOf(parentID), ...failed].filter(
      (launch) =>
        launch.childID === null &&
        (agent === null || judgeAgentOf({ agent }) === judgeAgentOf(launch)) &&
        (title === null || launch.title === null || launch.title === title),
    );
    // No two open launches share a title (prepareDispatch).
    const titled = title === null ? undefined : open.find((launch) => launch.title === title);
    const match = titled ?? (open.length === 1 ? open[0] : undefined);
    if (!match) return;
    if (failed.includes(match)) return settleLateChild(parentID, match, sessionID);
    match.childID = sessionID;
    commitDispatchStart(parentID, match, sessionID);
  };

  /**
   * A follow-up to a running worker can start its run after the last run's
   * end stopped the worker: the same worker runs again, unless another one
   * took its worktree meanwhile.
   */
  const runFollowUp = (
    child: string,
    { parentID, taskId, workerId }: { parentID: string; taskId: string; workerId: string },
  ): void => {
    if (!followUps.has(child)) return;
    const listed = new TaskStore(root).listTasks();
    const task = listed.ok ? listed.data.find((entry) => entry.id === taskId) : undefined;
    const row = task?.workers.find((entry) => entry.id === workerId);
    if (!listed.ok || !task || row?.data.state !== "stopped") return;
    followUps.delete(child);
    const worktree = worktreeOf(row);
    if (worktree !== null && holderOf(listed.data, worktree, workerId) !== null) return;
    reopenWorker(parentID, { task, entry: row }, worktree);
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
      const agent = typeof data.agent === "string" ? data.agent : null;
      await bindCreatedSession({ sessionID, parentID, directory, title, agent });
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
    if (type === "session.execution.started")
      for (const resumed of continuations.values())
        if (resumed.childID === sessionID) resumed.started = true;
    if (type === "session.execution.started" && binding) runFollowUp(sessionID, binding);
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
