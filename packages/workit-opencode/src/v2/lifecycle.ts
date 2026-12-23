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
import { setTimeout } from "node:timers/promises";
import { holdsLiveState, isUncertainWorker } from "@workit-dev/core/src/core/workers";
import { selectFanout } from "@workit-dev/core/src/fanout";
import { currentBranch, worktreeTree } from "@workit-dev/core/src/git/rev";
import { nativeWorkerFor, workerCoordinatorFor, type DirectChildren } from "../tools/workit";
import { CONTINUATION_LINE } from "../runtime";
import { sameWorkspace } from "../shared/session";
import { spoolDenial } from "@workit-dev/core/src/hooks/deny-spool";
import { endSession, reapAtStart } from "@workit-dev/core/src/hooks/teardown";
import { roleForAgentType } from "@workit-dev/core/src/core/role-models";
import {
  ambiguousLaunch,
  clip,
  forTarget,
  isNativeAgent,
  launchTarget,
  listing,
  matchBinding,
  matchLaunch,
  misplacedWorker,
  namedWorkers,
  sliceLabel,
  unknownWorker,
  WORKER_ROLE,
  workerLine,
  workitWorktree,
  worktreeOf,
  type LaunchTarget,
} from "./launch-match";
import {
  childOf,
  holdIsOver,
  holdLine,
  holdOf,
  holds,
  isLaunching,
  isLeaseLine,
  LAUNCH_HOLD_MINUTES,
  leaseLine,
  rescoped,
  withHold,
  withLease,
  withoutLeases,
  workplaceOf,
  type ChildFacts,
  type HoldReason,
  STARTS_WITHIN_MS,
  type Lease,
} from "./worktree-holds";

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
  /** Whether a run is in progress; undefined when the host does not say. */
  running?: boolean;
  /** The host's stamps of the last run's start and of the last run's end. */
  busy?: number;
  idle?: number;
  /** When the host last changed the session. */
  updated?: number;
};

export type V2LifecycleDeps = {
  root: string;
  getSession: (sessionID: string) => Promise<V2SessionInfo | null>;
  /** The direct children of the session, asked of the host. */
  childrenOf?: (sessionID: string) => Promise<ChildFacts[]>;
  /** When the server this plugin runs in started (epoch ms). */
  serverStart?: number;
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

/** One coordinator `subagent` call, with the worker it launches if it has one.
 * In memory; one that works in a worktree is also written on its worker's row
 * (`LaunchHold`), so a reloaded plugin still holds the worktree and binds the
 * call's child. Any other worker stays `assigned` after a restart until the
 * lead launches, cancels or reassigns it. */
type PreparedDispatch = {
  coordinator: string;
  /** Both empty for a launch that runs without a worker, or lost it. */
  taskId: string;
  workerId: string;
  callID: string;
  childID: string | null;
  /** The launch's `description`: OpenCode titles the child session with it. */
  title: string | null;
  /** The description as the lead wrote it: another plugin can put it back. */
  asked: string | null;
  /** The agent the launch asked for; null when it is not known. */
  agent: string | null;
  /** The worktree an implementer works in, recorded on its row when its child starts. */
  worktree: string | null;
  /** Workit assigned this worker for the launch itself, so a failed launch stops it. */
  auto: boolean;
  /** When the call was let through, or failed (epoch ms). */
  at: number;
  /** OpenCode reported it failed: it reserves nothing, but its child may still appear. */
  failed: boolean;
  completionReport?: CompletionReport;
};

/** The launch of call `callID`; `worker` says which worker it is for, if any. */
const launchOf = (
  coordinator: string,
  callID: string,
  input: unknown,
  worker: Partial<PreparedDispatch> = {},
): PreparedDispatch => {
  const { description, agent } = record(input);
  const title = typeof description === "string" ? description : null;
  return {
    coordinator,
    taskId: "",
    workerId: "",
    callID,
    childID: null,
    title,
    asked: title,
    agent: typeof agent === "string" ? agent : null,
    worktree: null,
    auto: false,
    at: Date.now(),
    failed: false,
    ...worker,
  };
};

type CompletionReport = { outcome: "completed"; summary: string; evidenceIds: []; findingIds: [] };

type Worker = TaskRecord["workers"][number];
type Candidate = { task: TaskRecord; entry: Worker };
type Holder = Candidate & { why: HoldReason };

export type V2Lifecycle = {
  directChildren: DirectChildren;
  executeBefore: (event: V2ToolEvent) => Promise<void>;
  executeAfter: (event: V2ToolAfterEvent) => Promise<void>;
  handleEvent: (event: V2Event) => Promise<void>;
  pendingLaunch: (coordinator: string) => boolean;
  /** The lead cancelled the worker: no message sent to it holds its worktree any more. */
  workerCancelled: (workerId: string) => void;
};

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** A subagent launch Workit refuses on purpose: the only throw the launch veto spools as a denial. */
class LaunchRefused extends Error {}

/** Rows that name one worktree, as they were when the host was asked about their children. */
type Look = { worktree: string; rows: string; children: Map<string, ChildFacts> };

/** A launch needs the host's word on `rows` first; thrown before anything is written. */
class HostNotAsked extends Error {
  constructor(
    readonly worktree: string,
    readonly rows: Candidate[],
    /** How long to wait before the host is asked. */
    readonly wait = 0,
  ) {
    super(`the host was not asked about ${worktree}`);
  }
}

/** How often a launch asks the host when the rows change meanwhile. */
const LOOKS = 3;
/** How long a launch waits for all the host's answers about a worktree; then the rows decide. */
const ANSWERS_MS = 2_000;

/** The children of `rows`, and all that a change of would make the host's answer old. */
const rowsKey = (rows: Candidate[]): string =>
  JSON.stringify(rows.map(({ task, entry }) => [task.id, task.status, entry.id, entry.data]));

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
    objective: assignment.objective.slice(0, 60),
    stoppingCondition: assignment.stoppingCondition.slice(0, 80),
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
  `delegation_lineage_denied: this child is a judge (${agent ?? "its launch says so"}) and never becomes ${clip(asked, 60)}: it does not change the work it judged; for another round of it: ${continueCall(childID, agent ?? ROLE_AGENT.reviewer)}; to have the work changed, launch a new workit-implementer subagent without a sessionID, with "WORKTREE: <the worktree>" as the prompt's first line`;

/**
 * Why a child no worker row covers cannot be continued, with the next call:
 * for the role asked for, or for `agent`, what the child itself runs as (null:
 * the host does not say, so it may be a judge and is never made an implementer).
 */
const unassignedContinuation = (input: unknown, agent: string | null): string => {
  const { role } = launchAssignment(agent === null ? input : { ...record(input), agent });
  const next =
    role === "implementer" && agent !== IMPLEMENTER_AGENT
      ? `${agent === null ? "Workit cannot see which agent it runs as" : `it runs as ${clip(agent, 60)}`}, so it does not become an implementer; launch a new workit-implementer subagent without a sessionID, with \`WORKTREE: <the worktree>\` as the prompt's first line (for a review, a new workit-verifier or workit-reviewer)`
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
const RETRY_FIELD = 60;

/**
 * A sessionID that names no direct child of this coordinator (often an
 * invented one): a sessionID only continues a launched child, so the retry
 * is the same call without it (#1199).
 */
const unknownContinuation = (input: unknown): string => {
  const { sessionID, agent, description, prompt, model } = record(input);
  // OpenCode requires the first three; a launch that left one out gets it here.
  const whole = {
    description: description ?? "New worker",
    prompt: prompt ?? "<its work>",
    agent: agent ?? "general",
    ...(model === undefined ? {} : { model }),
  };
  const retry = Object.fromEntries(
    Object.entries(whole).map(([key, value]) => [
      key,
      typeof value === "string" && value.length > RETRY_FIELD
        ? `${value.slice(0, RETRY_FIELD)}… (unchanged)`
        : value,
    ]),
  );
  return `delegation_lineage_denied: a continuation sessionID must name an existing direct child of the coordinator, and ${clip(JSON.stringify(sessionID) ?? "", RETRY_FIELD)} names none (a sessionID only continues a subagent this session launched; never invent one). To start a new worker, omit sessionID and launch again with the rest unchanged: subagent ${JSON.stringify(retry)}`;
};

/** The row records `worktree` once, so a restarted plugin still knows who holds it. */
const recordWorktree = (entry: Worker, worktree: string | null): Worker =>
  worktree === null || worktreeOf(entry) !== null
    ? entry
    : rescoped(entry, (lines) => [...lines, worktreeLine(worktree)]);

/** Which run of its child a row is at: a reopen counts it up on the row, where a reload keeps it. */
const runOf = (entry: Worker): number =>
  Number(/^RUN: (\d+)$/mu.exec(entry.data.assignment.scope.description)?.[1] ?? 1);

/** The call that continues a worker, on its row until its child runs again: a reload keeps it. */
const callLine = (callID: string): string => `CONTINUING CALL: ${callID}`;

/** Before the id of a call to a worker whose run lasts: should that run end first, the next is to come. */
const FOLLOW_UP = "follow-up:";
/** The same, where the host showed that run over at the call or its result: its end is only not handled yet. */
const LATE = "late:";
const followUpOf = (call: string | undefined): string | undefined =>
  /^(?:follow-up|late):(.+)$/u.exec(call ?? "")?.[1];

const openCallOf = (entry: Worker): string | undefined =>
  /^CONTINUING CALL: (?!hold:)(\S+)$/mu.exec(entry.data.assignment.scope.description)?.[1];

/** `entry` with `call` as its one open call, at its next run if `next`. */
const withCall = (entry: Worker, call: string | null, next = false): Worker =>
  rescoped(entry, (lines) => [
    ...lines.filter(
      (line) =>
        isLeaseLine(line) || !(next ? CONTINUATION_LINE.test(line) : line.startsWith(callLine(""))),
    ),
    ...(next ? [`RUN: ${runOf(entry) + 1}`] : []),
    ...(call === null ? [] : [callLine(call)]),
  ]);

const handleOf = (entry: Worker): string | null =>
  entry.data.session?.kind === "host" ? entry.data.session.handle : null;

const rowsOf = (tasks: TaskRecord[]): Candidate[] =>
  tasks.flatMap((task) => task.workers.map((entry) => ({ task, entry })));

/** Whether `coordinator` assigned this worker. */
const assignedBy = ({ provenance: { session } }: Worker, coordinator: string): boolean =>
  session?.kind === "host" && session.host === "opencode" && session.handle === coordinator;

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
  const { root, serverStart = Date.now() - process.uptime() * 1000 } = deps;
  const directChildren: DirectChildren = new Map();
  /** Children launched as judges without an assignment (#1150): they continue unmanaged. */
  const judgeChildren = new Set<string>();
  /** The worktree of a child launched before this branch had a task: a continuation assigns it there. */
  const unmanagedWorktrees = new Map<string, string>();
  /** What each child was launched as, for a host lookup that does not say it. */
  const childAgents = new Map<string, string>();
  /** Running children the lead sent more work, with the run the host showed then: their next run is that work, not a stray start. */
  const followUps = new Map<string, number | undefined>();
  /** The last round's report by each continuing call this plugin let through, put back when it fails. */
  const lastReports = new Map<string, Worker["data"]["report"]>();
  /** Each continued child as the host showed it then, until a later run of it ends. */
  const continuedFrom = new Map<string, V2SessionInfo>();
  /** The child of each follow-up whose call has no result yet. */
  const openFollowUps = new Map<string, string>();
  /** The lead of each continuing call that has no result yet. */
  const openCalls = new Map<string, string>();
  /** The child of each continuing call this plugin let through or heard the result of, while its run may come. */
  const knownCalls = new Map<string, string>();
  /**
   * The children whose run is to come by a call no result settles any more:
   * read from the rows at the first run or step, then kept here. `owed`: this
   * plugin saw the run before it end. `doubted`: at the last look the child
   * did not run, but it may be only just starting.
   */
  let toCome: Map<string, ToCome> | null = null;
  type ToCome = Continued & { lead: string; call: string; owed: boolean; doubted: boolean };
  // Reservation is synchronous (no await between reading the free workers and
  // recording the launch), so two concurrent calls never reserve the same worker.
  const launches = new Set<PreparedDispatch>();
  /** Launches made before this start are not in `launches`; their children may still appear. */
  const startedAt = Date.now();
  /** Every launch of the coordinator whose child may still appear, with or without a worker. */
  const launchesOf = (coordinator: string): PreparedDispatch[] =>
    [...launches].filter(
      (launch) => launch.coordinator === coordinator && !(launch.failed && holdIsOver(launch.at)),
    );
  const pendingOf = (coordinator: string): PreparedDispatch[] =>
    launchesOf(coordinator).filter((launch) => launch.workerId !== "" && !launch.failed);
  const lifecycleBindings = new Map<
    string,
    { parentID: string; taskId: string; workerId: string }
  >();
  /** A launch nothing was heard of for so long that it no longer holds its worktree. */
  const lapsed = (pending: PreparedDispatch): boolean =>
    pending.worktree !== null && pending.childID === null && holdIsOver(pending.at);
  const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const coreFor = (store: TaskStore, actor: string, native = false): WorkitCore =>
    new WorkitCore(store, {
      root,
      caller: { host: "opencode", actor },
      capabilities: [],
      constraints: [],
      now,
      ...(native && { nativeWorker: nativeWorkerFor(directChildren, actor) }),
    });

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
      task.workers.some((entry) => assignedBy(entry, coordinator)));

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

  /** The task bound to this checkout's branch right now (#264), if any. */
  const currentTaskId = (store: TaskStore): string | null => {
    const report = store.keyReport();
    return report.ok ? (report.data.bound[0]?.id ?? null) : null;
  };

  /** Every assigned worker is already launching: the exact cancel calls that release them (review L3). */
  const unsettledLaunch = (coordinator: string): string => {
    return listing(
      "recovery_required: a previous native subagent launch is unsettled and holds every assigned worker; wait for it to settle, or assign another worker for this launch",
      "; or, when it is gone, release a worker and launch again: ",
      pendingOf(coordinator).map(
        ({ workerId }) =>
          `workit_worker {"action":"cancel","workerId":"${workerId}","reason":"launch not observed"}`,
      ),
    );
  };

  /** The agent `entry`'s child runs as. */
  const agentOf = (entry: Worker): string =>
    childAgents.get(handleOf(entry) ?? "") ?? ROLE_AGENT[entry.data.assignment.role];

  /** `head` with the coordinator's running workers, each with the fields that make this call continue it. */
  const orContinue = (head: string, coordinator: string): string => {
    const tasks = new TaskStore(root).listTasks();
    return listing(
      head,
      "; or continue a running worker, this same call with its fields: ",
      rowsOf(tasks.ok ? tasks.data : [])
        .filter(
          ({ task, entry }) =>
            task.status === "active" &&
            entry.data.state === "running" &&
            workerCoordinatorFor(task, entry) === coordinator,
        )
        .map(
          ({ entry }) =>
            `${entry.id}${sliceLabel(entry)} ${JSON.stringify({ sessionID: handleOf(entry), agent: agentOf(entry) })}`,
        ),
    );
  };

  /** An implementer launch needs no assign call once its prompt names a Workit worktree. */
  const implementerHint = (input: unknown): string => {
    if (launchAssignment(input).role !== "implementer") return "";
    const create = launchTarget(root, input).create ?? "workit fanout worktree create <slice>";
    return `; or, with no assign call, run \`${create}\` and launch with the prompt it prints`;
  };

  /** The live implementer, or its launch still open, that works in `worktree` by its row; null when none does. */
  const holderOf = (
    tasks: TaskRecord[],
    worktree: string,
    except: string | null = null,
  ): Holder | null => {
    // A launch whose child was seen but not bound yet holds on past its time.
    const seen = new Set(
      [...launches].filter((open) => !open.failed && open.childID).map((open) => open.workerId),
    );
    const at = Date.now();
    for (const { task, entry } of rowsOf(tasks)) {
      const closed = task.status === "closed";
      if (entry.id === except) continue;
      const why = holds(entry, { now: at, child: null, closed, seen: seen.has(entry.id) });
      const place = why === "launching" ? holdOf(entry)?.worktree : workplaceOf(entry);
      if (why !== null && place === worktree) return { task, entry, why };
    }
    return null;
  };

  /**
   * Who keeps `worktree` from a new worker: by its row, or by what the host
   * said in `look`. Synchronous, so nothing comes between this and the write
   * that takes the worktree; throws when the host was not asked about the rows
   * as they are now. `except`: the worker and the child that go on there.
   */
  const keeperOf = (
    tasks: TaskRecord[],
    worktree: string,
    look: Look | null,
    except: { workerId?: string; child?: string } = {},
  ): Holder | null => {
    const holder = holderOf(tasks, worktree, except.workerId);
    if (holder) return holder;
    const rows = rowsOf(tasks).filter(
      ({ entry }) =>
        entry.data.assignment.role === "implementer" &&
        entry.id !== except.workerId &&
        childOf(entry) !== null &&
        childOf(entry) !== except.child &&
        workplaceOf(entry) === worktree,
    );
    if (rows.length === 0) return null;
    if (look?.worktree !== worktree || look.rows !== rowsKey(rows))
      throw new HostNotAsked(worktree, rows);
    for (const { task, entry } of rows) {
      const child = look.children.get(childOf(entry)!) ?? null;
      const closed = task.status === "closed";
      const facts = { serverStart, child, closed, open: openCalls, known: knownCalls };
      const why = holds(entry, { ...facts, now: Date.now() });
      if (why === null) continue;
      // A message no one follows any more: whether its run comes shows in a moment.
      const later = Date.now() + STARTS_WITHIN_MS + 1;
      if (why === "call" && holds(entry, { ...facts, now: later }) === null)
        throw new HostNotAsked(worktree, rows, STARTS_WITHIN_MS + 1);
      return { task, entry, why };
    }
    return null;
  };

  /** Tells `heard` what the host says of `child`; its own subagents are asked for only while it is idle. */
  const askAbout = async (child: string, heard: (facts: ChildFacts) => void): Promise<void> => {
    const shown = await readSession(child);
    if (!shown) return;
    const { running, busy, updated } = shown;
    heard({ running, busy, updated });
    if (running !== false) return;
    try {
      heard({ running, busy, updated, below: await deps.childrenOf?.(child) });
    } catch {
      // The child itself was heard.
    }
  };

  /** Runs `section`, which has no await, asking the host first whenever it needs that. */
  const withLook = async <T>(
    section: (look: Look | null) => T,
    asked: () => Promise<void> = async () => {},
  ): Promise<T> => {
    let look: Look | null = null;
    let left = ANSWERS_MS;
    for (let looks = 0; ; looks += 1) {
      try {
        return section(look);
      } catch (error) {
        if (!(error instanceof HostNotAsked)) throw error;
        const { worktree, rows, wait } = error;
        if (looks === LOOKS)
          throw new LaunchRefused(
            `recovery_required: the workers of worktree ${worktree} changed each of the ${LOOKS} times Workit asked OpenCode whether one still runs there; launch again unchanged in a moment, or give this work its own worktree: \`workit fanout worktree create <slice>\``,
          );
        if (wait > 0) await setTimeout(wait);
        const children = [...new Set(rows.map(({ entry }) => childOf(entry)!))];
        const facts = new Map<string, ChildFacts>();
        const began = performance.now();
        // Neither rejects, so an answer that comes too late goes unheard.
        const answers = children.map((child) =>
          askAbout(child, (heard) => facts.set(child, heard)),
        );
        await Promise.race([
          Promise.all([...answers, asked()]),
          setTimeout(left, undefined, { ref: false }),
        ]);
        left = Math.max(0, left - (performance.now() - began));
        look = { worktree, rows: rowsKey(rows), children: new Map(facts) };
      }
    }
  };

  /** The lease of call `callID` to `child`; null where the host does not say when a session runs. */
  const leaseFor = (callID: string, { running, busy }: V2SessionInfo): Lease | null =>
    running === undefined || busy === undefined ? null : { callID, at: Date.now(), busy };

  /** Takes the leases `gone` names off the rows of `child`. */
  const dropLeases = (child: string, gone: (lease: Lease) => boolean): void => {
    const listed = new TaskStore(root).listTasks();
    for (const { task, entry } of rowsOf(listed.ok ? listed.data : []))
      if (childOf(entry) === child && withoutLeases(entry, gone) !== entry)
        changeWorker(task.id, entry.id, (row) => withoutLeases(row, gone));
  };

  /** Why a worktree is not free though its worker's row is settled: the host's word, and how to go on. */
  const heldByHost = (coordinator: string, worktree: string, holder: Holder): string => {
    const { task, entry, why } = holder;
    const child = childOf(entry)!;
    const cancel = `workit_worker ${JSON.stringify({ action: "cancel", taskId: task.id, workerId: entry.id, reason: why === "call" ? "its message is not wanted" : "its server died" })}`;
    const [what, end] =
      why === "call"
        ? [
            `a message sent to its session ${child} has not started a run yet`,
            `launch again unchanged once that run is over (one that never starts lets go after ${LAUNCH_HOLD_MINUTES} minutes), or let go of it: ${cancel}`,
          ]
        : [
            why === "busy"
              ? `OpenCode shows its session ${child} still running`
              : `OpenCode shows a subagent of its session ${child} still running`,
            `launch again unchanged once it is over; to stop it, open session ${child} in OpenCode and press Esc${task.status === "closed" ? "" : `; if that does nothing, its server died: ${cancel}, then launch again unchanged`}`,
          ];
    const other =
      workerCoordinatorFor(task, entry) === coordinator
        ? `to give it this work too, ${continueCall(child, agentOf(entry))}`
        : "or give this work its own worktree: `workit fanout worktree create <slice>`";
    return `recovery_required: worktree ${worktree} is held by worker ${entry.id}${sliceLabel(entry)}, which is ${entry.data.state}, but ${what}; ${end}; ${other}`;
  };

  /** Two workers never share a worktree: who holds it, and the call that goes on. */
  const heldWorktree = (coordinator: string, worktree: string, holder: Holder): string => {
    const { task, entry, why } = holder;
    if (why !== "row" && why !== "launching") return heldByHost(coordinator, worktree, holder);
    const launching = why === "launching";
    const cancel = `workit_worker ${JSON.stringify({ action: "cancel", taskId: task.id, workerId: entry.id, reason: launching ? "launch not observed" : "its run ended" })}`;
    const lead = workerCoordinatorFor(task, entry);
    const child = handleOf(entry) ?? "ses_<its id>";
    if (lead === coordinator && toCome?.get(child)?.owed)
      return `recovery_required: worktree ${worktree} is held by worker ${entry.id}${sliceLabel(entry)}: a follow-up you sent it came after its run and has not started yet; launch again unchanged now, or give it this work too: ${continueCall(child, agentOf(entry))}`;
    const next = launching
      ? `wait for that launch to settle (one that never does lets go after ${LAUNCH_HOLD_MINUTES} minutes)`
      : lead !== coordinator
        ? `that worker belongs to another lead (session ${lead ?? "unknown"}), so give this work its own worktree: \`workit fanout worktree create <slice>\``
        : `to give it more work, continue it: ${continueCall(child, agentOf(entry))}`;
    return `recovery_required: worktree ${worktree} is held by worker ${entry.id}${sliceLabel(entry)}, which is ${launching ? "already being launched by another subagent call" : entry.data.state}; ${next}; if that worker is gone, ${cancel}, then launch again unchanged`;
  };

  /**
   * Assigns the worker a launch on `target` is for: from its planned
   * slice, else from the launch's own description. Its scope is the task's,
   * as for an assign call that names none, and records the worktree and
   * the `call` line it is made for, in the one write that makes the row.
   */
  const assignTarget = (
    coordinator: string,
    taskId: string,
    input: unknown,
    target: LaunchTarget,
    call: string,
  ): Candidate | { refused: string } => {
    const store = new TaskStore(root);
    const task = store.readTask(taskId);
    const { slice, worktree } = target;
    const described = launchAssignment(input);
    const goal = slice?.goal.split("\n")[0].trim();
    const objective = slice ? `${slice.id}: ${goal || described.objective}` : described.objective;
    const assignment = { ...described, objective: objective.slice(0, 200) };
    const refused = (error: string) => ({
      refused: `recovery_required: Workit could not assign the worker for ${worktree}: ${clip(error, 200)}; assign it, then launch again unchanged: ${assignCall(taskId, assignment)}`,
    });
    if (!task.ok) return refused(task.error);
    const { paths, exclusions } = task.data.intent.data.scope;
    const lines = [worktreeLine(worktree), call];
    const assigned = coreFor(store, coordinator).worker({
      schemaVersion: 1,
      action: "assign",
      taskId,
      assignment: {
        ...assignment,
        scope: { description: lines.join("\n"), paths, exclusions },
        decisionIds: [],
        requirementIds: [],
        candidateId: null,
      },
    });
    return assigned.ok ? { task: task.data, entry: assigned.data } : refused(assigned.error);
  };

  /** `entry` as its child runs: it keeps its worktree, and its binding unless the store has no identity. */
  const startedRow = (
    coordinator: string,
    { task, entry }: Candidate,
    worktree: string | null,
  ): Worker => {
    const kept = recordWorktree(withHold(entry, null), worktree);
    const repo = repoOf(new TaskStore(root));
    if (kept.data.binding || repo === null) return kept;
    const minted = mintBinding({
      workerId: entry.id,
      taskKey: task.id,
      repo,
      role: entry.data.assignment.role,
      lead: coordinator,
    });
    return minted.ok ? { ...kept, data: { ...kept.data, binding: minted.data } } : kept;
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
        : `recovery_required: no assigned Workit worker is attributable to this launch (assignments are branch-scoped); assign one, then launch again: ${assignCall(current, launchAssignment(input))} (a workit-verifier or another judge needs none)`;
    const listed = store.listTasks();
    const hinted = current === null ? base : `${base}${implementerHint(input)}`;
    if (!listed.ok) return hinted;
    const stale = rowsOf(listed.data)
      .filter(
        ({ task, entry }) =>
          task.status === "active" &&
          task.id !== current &&
          (entry.data.state === "assigned" || entry.data.state === "running") &&
          assignedBy(entry, coordinator),
      )
      .map(
        ({ task, entry }) =>
          `workit_worker {"action":"cancel","taskId":"${task.id}","workerId":"${entry.id}","reason":"stale worker from another branch"}`,
      );
    return stale.length > 0
      ? listing(base, "; cancel your workers on other tasks that are stale: ", stale)
      : orContinue(hinted, coordinator);
  };

  /**
   * A lead who switches branches leaves its assigned worker on the old
   * branch's task (#316). With exactly one such unlaunched worker and an
   * active task on this branch, assign the same brief here and cancel the
   * old entry with a reason that names both tasks. Null when it could not.
   */
  const rebindStaleWorker = (
    coordinator: string,
    current: string,
    { task: from, entry }: Candidate,
  ): Candidate | null => {
    const store = new TaskStore(root);
    const target = store.readTask(current);
    if (!target.ok || target.data.status !== "active") return null;
    const core = coreFor(store, coordinator);
    const assigned = core.worker({
      schemaVersion: 1,
      action: "assign",
      taskId: current,
      assignment: entry.data.assignment,
    });
    if (!assigned.ok) return null;
    const cancelled = core.worker({
      schemaVersion: 1,
      action: "cancel",
      taskId: from.id,
      workerId: entry.id,
      reason: `rebound to task ${current} (worker ${assigned.data.id}) after a branch switch`,
    });
    // The copy goes: the launch that is refused now moves the worker when it comes again.
    if (!cancelled.ok) {
      const reason = `not moved from task ${from.id}: ${cancelled.error}`;
      const { id: workerId } = assigned.data;
      core.worker({ schemaVersion: 1, action: "cancel", taskId: current, workerId, reason });
      return null;
    }
    const latest = store.readTask(current);
    if (latest.ok)
      core.task({
        schemaVersion: 1,
        action: "progress",
        taskId: current,
        progress: {
          ...latest.data.progress,
          summary: `${latest.data.progress.summary} (worker ${assigned.data.id} rebound from task ${from.id} after a branch switch)`,
        },
      });
    return { task: target.data, entry: assigned.data };
  };

  /** A `WORKER:` name that is neither this worktree's slice nor a known worker: who it could be. */
  const unknownLaunch = (
    coordinator: string,
    name: string,
    target: LaunchTarget,
    free: Candidate[],
  ): string => {
    const refused = `recovery_required: this launch's \`WORKER: ${clip(name, 60)}\` names no free worker of this coordinator and not the slice of ${target.worktree}; launch again with \`WORKER: ${target.slice?.id ?? path.basename(target.worktree)}\` and Workit assigns the worker`;
    return free.length > 0
      ? listing(
          refused,
          ", or with the line of the assigned worker it is for: ",
          free.map(workerLine),
        )
      : orContinue(refused, coordinator);
  };

  const prepareDispatch = (
    coordinator: string,
    callID: string,
    input: unknown,
    judge: boolean,
    look: Look | null,
  ): "prepared" | "unsettled" | "unbound" | "unassigned" | "unmanaged" | { refused: string } => {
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
    const native = isNativeAgent(fields?.agent);
    const prompt = typeof fields?.prompt === "string" ? fields.prompt : "";
    const carried = parseBindingLine(native ? unquoted(prompt) : prompt);
    let eligible = rowsOf(managed).filter(
      ({ entry }) =>
        entry.data.state === "assigned" &&
        entry.data.session === null &&
        assignedBy(entry, coordinator),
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
    let { role } = launchAssignment(input);
    if (native) {
      // It runs without a worker unless it names one, and then works as that one's role.
      eligible = namedWorkers(
        carried ? { prompt: `WORKER: ${carried.workerId}` } : input,
        eligible,
        eligible.filter(
          ({ task, entry }) => task.id === current && (carried !== null || !reserved.has(entry.id)),
        ),
      );
      if (eligible.length === 0) return "unassigned";
      role = eligible[0].entry.data.assignment.role;
    }
    const repo = repoOf(store);
    if (carried && carried.repo !== repo) return { refused: foreignBinding(carried, repo) };
    const target =
      judge || role === "reviewer"
        ? null
        : launchTarget(root, input, parseBindingLine(unquoted(prompt))?.workerId ?? null).target;
    const worktree = role === "implementer" ? (target?.worktree ?? null) : null;
    if (worktree !== null) {
      const holder = keeperOf(listed.data, worktree, look);
      if (holder) return { refused: heldWorktree(coordinator, worktree, holder) };
    }
    const misplaced = target && misplacedWorker(input, target, eligible);
    if (misplaced)
      return {
        refused: `recovery_required: this launch names worker ${misplaced.workerId}, which is assigned to worktree ${misplaced.recorded}, but its WORKTREE is ${target.worktree}; launch it with \`WORKTREE: ${misplaced.recorded}\`, or for ${target.worktree} with \`WORKER: ${target.slice?.id ?? path.basename(target.worktree)}\``,
      };
    // A judge binds only a reviewer assignment (#1150), a decider only one its prompt names.
    let here = eligible.filter(
      ({ task, entry }) =>
        task.id === current &&
        (!judge ||
          (entry.data.assignment.role === "reviewer" &&
            (fields?.agent !== "workit-decider" || prompt.includes(entry.id)))),
    );
    if (here.length === 0 && current !== null && !judge) {
      const others = eligible.filter((item) => item.task.id !== current);
      const stale = target ? forTarget(input, target, role, others) : others;
      // The lone worker left on another branch's task moves here once nothing refuses the launch.
      if (stale.length === 1) here = stale;
    }
    if (current === null || (here.length === 0 && !target)) return "unbound";
    const unreserved = here.filter(({ entry }) => !reserved.has(entry.id));
    const free = target && !native ? forTarget(input, target, role, unreserved) : unreserved;
    const taken = [
      ...reserved,
      ...eligible
        .filter((item) => item.task.id !== current && !here.includes(item))
        .map(({ entry }) => entry.id),
    ];
    if (free.length === 0 && !target && !native) return judge ? "unassigned" : "unsettled";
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
      if (carried && carried.taskKey !== null && carried.taskKey !== current)
        return { refused: staleBinding(carried, current) };
      const ended = rowsOf(managed).filter(
        ({ task, entry }) =>
          entry.data.state === "stopped" && workerCoordinatorFor(task, entry) === coordinator,
      );
      const unknown = unknownWorker(
        input,
        target,
        ended.map(({ entry }) => entry.id),
      );
      if (unknown !== null)
        return { refused: unknownLaunch(coordinator, unknown, target, unreserved) };
      const hold = { callID, at: Date.now(), auto: true, worktree: target.worktree };
      const made = assignTarget(coordinator, current, input, target, holdLine(hold));
      if ("refused" in made) return made;
      match = { kind: "bound", item: made };
      auto = true;
    }
    if (match === null) {
      if (judge) return "unbound";
      const name = carried!.workerId;
      const assignment = launchAssignment(input);
      return {
        refused: `recovery_required: this launch's BINDING: line names worker ${clip(name, 60)}, and no free assigned worker of this coordinator on the current branch's task has that id or slice name; assign it (its objective naming the slice), then launch again with the brief unchanged: ${assignCall(current, { ...assignment, objective: `${name}: ${assignment.objective}`.slice(0, 200) })}`,
      };
    }
    if (match.kind === "ambiguous")
      return { refused: ambiguousLaunch(match.items, match.named, free) };
    if (match.kind === "named_elsewhere") {
      // A judge names the implementer whose work it reads.
      const { workerId } = match;
      if (judge && !here.some(({ entry }) => entry.id === workerId)) return "unassigned";
      return reserved.has(match.workerId)
        ? {
            refused: `recovery_required: worker ${match.workerId} is already being launched by another subagent call; wait for it to settle, or workit_worker {"action":"cancel","workerId":"${match.workerId}","reason":"launch not observed"} before launching it again`,
          }
        : { refused: unboundLaunch(coordinator, input) };
    }
    if (carried && carried.taskKey !== null && carried.taskKey !== current)
      return { refused: staleBinding(carried, current) };
    const item =
      match.item.task.id === current
        ? match.item
        : rebindStaleWorker(coordinator, current, match.item);
    if (item === null) return "unbound";
    const { task, entry } = item;
    // OpenCode titles the child with the description; two open launches with
    // one title (or a failed one whose child may still appear) could not be
    // told apart at session.created, so this one gets its worker's id appended
    // (in place: the host runs the tool with it).
    const titles = new Set(launchesOf(coordinator).map((launch) => launch.title));
    const described = fields?.description;
    if (fields && typeof described === "string" && titles.has(described)) {
      let title = `${described} [${entry.id}]`;
      for (let n = 2; titles.has(title); n += 1) title = `${described} [${entry.id} ${n}]`;
      fields.description = title;
    }
    const at = Date.now();
    auto ||= holdOf(entry)?.auto ?? false;
    // A worker made for this launch was written with its hold.
    if (
      worktree !== null &&
      holdOf(entry)?.callID !== callID &&
      !changeWorker(task.id, entry.id, (row) => withHold(row, { callID, at, auto, worktree }))
    )
      return {
        refused: `recovery_required: Workit could not record the launch of worker ${entry.id} (its task changed meanwhile); launch again unchanged`,
      };
    launches.add(
      launchOf(coordinator, callID, input, {
        taskId: task.id,
        workerId: entry.id,
        worktree,
        auto,
        at,
        ...(typeof described === "string" && { asked: described }),
      }),
    );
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
    change: (row: Worker, task: TaskRecord, now: string) => Worker,
  ): boolean =>
    changeTask(taskId, (task, recordedAt) => {
      const row = task.workers.find((entry) => entry.id === workerId);
      const next = row && change(row, task, recordedAt);
      return next === row
        ? null
        : { ...task, workers: task.workers.map((entry) => (entry === row ? next! : entry)) };
    });

  /** A failed launch counts for its hold time: its child may still appear. */
  const rememberFailed = (launch: PreparedDispatch): void => {
    for (const old of launches) if (old.failed && holdIsOver(old.at)) launches.delete(old);
    launches.add(Object.assign(launch, { failed: true, at: Date.now() }));
  };

  /**
   * A launch OpenCode failed before any child was seen lets go at once: a
   * worker Workit assigned for it is stopped, one the lead assigned is as it
   * was. It is remembered, since its child may still appear.
   */
  const releaseLaunch = (launch: PreparedDispatch): void => {
    changeWorker(launch.taskId, launch.workerId, (row) => {
      if (row.data.state !== "assigned") return row;
      const kept = withHold(row, null);
      return launch.auto ? { ...kept, data: { ...kept.data, state: "stopped" as const } } : kept;
    });
    rememberFailed(launch);
  };

  /**
   * The child of a launch that was reported failed: it is that launch's
   * worker while nothing took its place. Else it stays without a worker, so
   * Workit's tools refuse it; this adapter has no way to end its session.
   */
  const settleLateChild = (late: PreparedDispatch, childID: string): void => {
    launches.delete(late);
    const listed = new TaskStore(root).listTasks();
    const taken =
      !listed.ok ||
      pendingOf(late.coordinator).some((pending) => pending.workerId === late.workerId) ||
      (late.worktree !== null && holderOf(listed.data, late.worktree) !== null);
    if (taken) return;
    if (late.auto)
      changeWorker(late.taskId, late.workerId, (row) =>
        row.data.state === "stopped" && row.data.session === null
          ? { ...row, data: { ...row.data, state: "assigned" as const } }
          : row,
      );
    commitDispatchStart(late, childID);
  };

  /** The launches written on the rows of `coordinator`'s waiting workers. */
  const heldRows = (coordinator: string) => {
    const listed = new TaskStore(root).listTasks();
    return rowsOf(listed.ok ? listed.data : []).flatMap(({ task, entry }) => {
      if (task.status !== "active" || entry.data.state !== "assigned") return [];
      const hold = assignedBy(entry, coordinator) ? holdOf(entry) : null;
      return hold ? [{ ...hold, taskId: task.id, workerId: entry.id }] : [];
    });
  };

  /** The launch of call `callID` a plugin that has since reloaded let through, from its worker's row. */
  const heldLaunch = (
    coordinator: string,
    callID: string,
    input: unknown,
  ): PreparedDispatch | undefined => {
    const held = heldRows(coordinator).find((hold) => hold.callID === callID);
    return held && launchOf(coordinator, callID, input, held);
  };

  /** Leads whose run ended since this start: no launch call from before it is still open. */
  const endedLeads = new Set<string>();
  /** Whether a launch from before this start has no result yet: with its title unknown, any child may be its own. */
  const heldBeforeStart = (coordinator: string): boolean => {
    const known = new Set([...launches].map(({ callID }) => callID));
    if (endedLeads.has(coordinator)) return false;
    return heldRows(coordinator).some(({ callID }) => !known.has(callID));
  };

  /** The run the worker of `child` is at now; undefined when it has none yet. */
  const runOfChild = (child: string): number | undefined => {
    const listed = new TaskStore(root).listTasks();
    const row = rowsOf(listed.ok ? listed.data : []).findLast(
      ({ task, entry }) => task.status === "active" && handleOf(entry) === child,
    );
    return row && runOf(row.entry);
  };

  /** Puts a stopped worker back to running for its child's next round; false when it could not. */
  const reopenWorker = (
    coordinator: string,
    { task: { id: taskId }, entry: stopped }: Candidate,
    worktree: string | null,
    callID: string | null = null,
    lease: Lease | null = null,
  ): boolean => {
    let reopened = false;
    const written = changeWorker(taskId, stopped.id, (row, task, recordedAt) => {
      reopened = row.data.state === "running";
      if (task.status !== "active" || row.data.state !== "stopped") return row;
      reopened = true;
      owedEnds.delete(handleOf(row) ?? "");
      const started = startedRow(coordinator, { task, entry: row }, worktree);
      const next = withLease(withCall(started, callID, true), lease);
      return { ...next, recordedAt, data: { ...next.data, state: "running", report: null } };
    });
    return written && reopened;
  };

  /** Changes the running worker of `child`, if it has one. */
  const changeRunning = (child: string, change: (row: Worker) => Worker): void => {
    const listed = new TaskStore(root).listTasks();
    for (const { task, entry } of rowsOf(listed.ok ? listed.data : []))
      if (entry.data.state === "running" && handleOf(entry) === child)
        changeWorker(task.id, entry.id, (row) =>
          row.data.state === "running" ? change(row) : row,
        );
  };

  /** A continuation that failed before its child ran again: the worker is stopped as it was. */
  const undoContinuation = (child: string, callID: string): void => {
    if (toCome?.get(child)?.call === callID) toCome.delete(child);
    changeRunning(child, (row) => {
      if (openCallOf(row) !== callID) return row;
      const report = row.data.report ?? lastReports.get(callID) ?? null;
      return { ...row, data: { ...row.data, state: "stopped", report } };
    });
  };

  /**
   * Follow-up `callID` has its result and no run is to come by it: it failed,
   * its run is over, or the run it was sent to `took` it, and so every one
   * sent before it. One still open takes its place on the row. `late`: that
   * run was over, so the row says that one is owed.
   */
  const settleFollowUp = (child: string, callID: string, how?: "took" | "late"): void => {
    const row = lifecycleBindings.get(child) ?? toCome?.get(child);
    const other = [...openFollowUps].find(([, of]) => of === child)?.[0];
    if (!row) return;
    changeWorker(row.taskId, row.workerId, (entry) => {
      const named = followUpOf(openCallOf(entry));
      if (named === undefined || !(how === "took" || named === callID)) return entry;
      if (how === "late") return withCall(entry, LATE + callID);
      toCome?.delete(child);
      return withCall(entry, other === undefined ? null : FOLLOW_UP + other);
    });
  };

  /** The running rows with an open call no plugin follows any more. */
  const readToCome = (): Map<string, ToCome> | null => {
    const listed = new TaskStore(root).listTasks();
    if (!listed.ok) return null;
    const found = new Map<string, ToCome>();
    for (const { task, entry } of rowsOf(listed.data)) {
      const [child, call] = [handleOf(entry), openCallOf(entry)];
      const lead = workerCoordinatorFor(task, entry);
      if (entry.data.state !== "running" || !child || !call || !lead) continue;
      if (lastReports.has(call) || openFollowUps.has(followUpOf(call) ?? call)) continue;
      const ids = { taskId: task.id, workerId: entry.id };
      found.set(child, { ...ids, lead, call, owed: false, doubted: false });
    }
    return found;
  };

  /**
   * Stops a worker whose next run does not come: its child does not run at two
   * looks in a row. Should the child start after all, it runs on.
   */
  const lookAt = async (child: string, open: ToCome): Promise<void> => {
    const running = (await readSession(child))?.running;
    if (toCome?.get(child) !== open) return;
    // An owed one was seen idle, so a host that does not say is no reason to wait on.
    const idle = open.owed ? running !== true : running === false;
    const again = open.doubted;
    open.doubted = idle && !again;
    if (!idle || !again) return;
    lifecycleBindings.set(child, { parentID: open.lead, ...open });
    followUps.set(child, undefined);
    undoContinuation(child, open.call);
    // Nor is another message that had its result known to start one: each holds for a moment more.
    knownCalls.delete(followUpOf(open.call) ?? open.call);
    for (const [call, of] of knownCalls)
      if (of === child && !openCalls.has(call)) knownCalls.delete(call);
  };

  /**
   * Looks at each child whose lead is past the call that continues it: at a
   * next step or run of the lead, or once the lead has no run at all. A mere
   * step says nothing of an owed run, which can start a moment later.
   */
  const settleForgotten = async (sessionID: string, type: string): Promise<void> => {
    toCome ??= readToCome();
    const step = type === "session.step.started";
    const terminal = !step && type !== "session.execution.started";
    for (const [child, open] of toCome ?? []) {
      if (child === sessionID || (step && open.owed)) continue;
      const { lead } = open;
      // The lead's run ended before the call had its result: it was cut off.
      if (terminal && lead === sessionID && openFollowUps.has(open.call)) open.doubted = true;
      if (lead === sessionID || (terminal && (await readSession(lead))?.running === false))
        await lookAt(child, open);
    }
  };

  /** A launch is a look too: its lead is past every call that has its result. */
  const settleAtLaunch = async (coordinator: string): Promise<void> => {
    for (const [child, open] of toCome ?? [])
      if (open.owed && open.lead === coordinator && !openCalls.has(open.call))
        await lookAt(child, open);
  };

  /**
   * Whether an event of a continued child waited behind a slow one and is of
   * an older run: the host still shows the run stamps of when it was continued.
   * They are compared for equality only, so a clock that jumps changes nothing.
   */
  const isOfOlderRun = async (child: string, starts: boolean): Promise<boolean> => {
    const then = continuedFrom.get(child);
    if (then?.idle === undefined) return false;
    const shown = await readSession(child);
    if (continuedFrom.get(child) !== then) return isOfOlderRun(child, starts);
    return shown?.idle === then.idle && !(starts && shown.busy !== then.busy);
  };

  /** The child of a continuation runs: its call's failure no longer stops the worker. */
  const continuationRuns = (child: string): void => {
    toCome?.delete(child);
    changeRunning(child, (row) => {
      // The run a follow-up was sent to can be the one whose start comes now.
      if (openCallOf(row)?.startsWith(FOLLOW_UP) && followUps.has(child)) return row;
      if (openCallOf(row) !== undefined) followUps.delete(child);
      return withCall(row, null);
    });
  };

  /**
   * Whether the end of a run leaves its follow-up `call` to run next. One this
   * plugin did not hear of counts only where the host can say that it never runs.
   */
  const isToFollow = (call: string, shown: V2SessionInfo): boolean => {
    const id = followUpOf(call);
    if (id === undefined) return false;
    return call.startsWith(LATE) || openFollowUps.has(id) || shown.running !== undefined;
  };

  /**
   * The run a follow-up was sent to ended before the follow-up was known to be
   * taken: in the write that ends that run the worker goes to its next one, so
   * its worktree is free at no moment. `shown`: the child as the host shows it.
   */
  const goToNextRun = (
    { task, entry }: Candidate,
    lead: string,
    call: string,
    shown: V2SessionInfo,
  ): boolean => {
    const sentAt = followUps.get(shown.id);
    const starts = shown.running === true || (sentAt !== undefined && shown.busy !== sentAt);
    const id = followUpOf(call)!;
    const ids = { taskId: task.id, workerId: entry.id };
    const written = changeWorker(ids.taskId, ids.workerId, (row, _, recordedAt) => {
      // Another process stopped it meanwhile.
      if (row.data.state !== "running" || openCallOf(row) !== call) return row;
      const next = withCall(row, starts ? null : id, true);
      return { ...next, recordedAt, data: { ...next.data, report: null } };
    });
    if (!written) return false;
    lifecycleBindings.set(shown.id, { parentID: lead, ...ids });
    toCome?.delete(shown.id);
    if (starts) {
      followUps.delete(shown.id);
      return true;
    }
    const owed = call.startsWith(LATE) || openFollowUps.has(id);
    lastReports.set(id, entry.data.report);
    continuedFrom.set(shown.id, shown);
    toCome?.set(shown.id, { ...ids, lead, call: id, owed, doubted: false });
    return true;
  };

  /**
   * The persisted judge rows of `child` launched by `coordinator`, by its
   * `<lead>:<child>` handle alone: a report leaves the row without its
   * binding, and the child is a judge on a closed task too.
   */
  const judgeRowsOf = (coordinator: string, child: string, tasks: TaskRecord[]) => {
    const actor = childSessionId(coordinator, child);
    return rowsOf(tasks).filter(
      ({ entry }) => entry.data.assignment.role === "reviewer" && handleOf(entry) === actor,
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
  const childTakenElsewhere = (pending: PreparedDispatch, childID: string): boolean => {
    const bound = lifecycleBindings.get(childID);
    if (bound && bound.workerId !== pending.workerId) return true;
    return pendingOf(pending.coordinator).some(
      (other) => other !== pending && other.childID === childID,
    );
  };

  const commitDispatchStart = (
    pending: PreparedDispatch,
    childID: string,
    retainPending = false,
  ): boolean => {
    const { coordinator } = pending;
    if (childTakenElsewhere(pending, childID)) return false;
    // Its hold ran out before it started: another worker may be there by now.
    if (pending.worktree !== null && holdIsOver(pending.at)) {
      const listed = new TaskStore(root).listTasks();
      if (!listed.ok) return false;
      if (holderOf(listed.data, pending.worktree, pending.workerId) !== null) {
        releaseLaunch(pending);
        return false;
      }
    }
    pending.childID = childID;
    const store = new TaskStore(root);
    const found = store.readTask(pending.taskId);
    const workspace = store.readWorkspace();
    if (!found.ok || !workspace.ok || !workspace.data) return false;
    const committed = coreFor(store, coordinator, true).observeWorkerLifecycle({
      expectedRevision: found.data.revision,
      expectedWorkspaceRevision: workspace.data.revision,
      taskId: pending.taskId,
      workerId: pending.workerId,
      state: "running",
      session: { kind: "host", host: "opencode", handle: childID },
      observation: { event: "running", sessionID: childID },
    });
    if (!committed.ok) return false;
    // The ledger keeps the binding, so a restarted plugin still resolves the child (#1205).
    changeWorker(pending.taskId, pending.workerId, (entry, task) =>
      startedRow(coordinator, { task, entry }, pending.worktree),
    );
    if (!retainPending) launches.delete(pending);
    lifecycleBindings.set(childID, {
      parentID: coordinator,
      taskId: pending.taskId,
      workerId: pending.workerId,
    });
    return true;
  };

  /** Worker ends that could not be written, by session: the next event writes them. */
  const owedEnds = new Map<string, () => Promise<boolean>>();

  /** Writes what was seen of a child. An end is of the `run` it was seen in: an older run's is dropped. */
  const observeLifecycle = async (
    sessionID: string,
    parentID: string,
    state: "running" | "stopped" | "unknown",
    binding?: { taskId: string; workerId: string },
    deleted = false,
    report?: CompletionReport,
    run?: number,
  ): Promise<boolean> => {
    // What this observation says is newer than an end still owed.
    owedEnds.delete(sessionID);
    const owe = (): false => {
      const written = typeof selected === "object" && selected?.entry.data.state === "stopped";
      if (state === "stopped" && !written)
        owedEnds.set(sessionID, () =>
          observeLifecycle(sessionID, parentID, state, binding, deleted, report, run),
        );
      return false;
    };
    /** The worker this session is, with the revisions of now; null when it is none. */
    const select = () => {
      const store = new TaskStore(root);
      const listed = store.listTasks();
      const workspace = store.readWorkspace();
      if (!listed.ok || !workspace.ok) return "unreadable" as const;
      if (!workspace.data || (!binding && deleted)) return null;
      const persisted = rowsOf(listed.data).filter(
        ({ task, entry }) =>
          task.status === "active" &&
          (entry.id === binding?.workerId || handleOf(entry) === sessionID),
      );
      const matches = persisted.filter(({ entry }) => entry.data.session?.kind === "host");
      if (matches.length !== 1) return null;
      const { task, entry } = matches[0];
      if (binding && (task.id !== binding.taskId || entry.id !== binding.workerId)) return null;
      if (entry.provenance.session?.kind !== "host") return null;
      return { store, task, entry, workspaceRevision: workspace.data.revision };
    };
    let selected = select();
    if (selected === "unreadable") return owe();
    if (selected === null) return false;
    run ??= runOf(selected.entry);
    let observed: V2SessionInfo | null = null;
    if (!deleted) {
      observed = await readSession(sessionID);
      if (!observed) return owe();
      const observedParent = parentOf(observed);
      if (!sameWorkspace(root, observed.directory) || !observedParent) return false;
      const coordinator = binding ? parentID : workerCoordinatorFor(selected.task, selected.entry);
      if (!coordinator || observedParent !== coordinator) return false;
      parentID = coordinator;
    }
    directChildren.set(sessionID, parentID);
    // No await from the read of the revisions to the write: only another process can come between.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      selected = select();
      if (selected === "unreadable") return owe();
      if (selected === null) return false;
      const { store, task, entry, workspaceRevision } = selected;
      if (state === "stopped" && runOf(entry) !== run) return true;
      const call = openCallOf(entry);
      if (state === "stopped" && entry.data.state === "running" && observed)
        if (call !== undefined && isToFollow(call, observed))
          return goToNextRun({ task, entry }, parentID, call, observed) || owe();
      const result = coreFor(store, parentID, true).observeWorkerLifecycle({
        taskId: task.id,
        workerId: entry.id,
        expectedRevision: task.revision,
        expectedWorkspaceRevision: workspaceRevision,
        state,
        session: { kind: "host", host: "opencode", handle: sessionID },
        ...(report ? { report } : {}),
        observation: { event: state, sessionID },
      });
      if (result.ok) {
        lifecycleBindings.set(sessionID, { parentID, taskId: task.id, workerId: entry.id });
        return true;
      }
      if (result.code !== "revision_conflict") break;
    }
    return owe();
  };

  /**
   * Stops the worker just started for `child` when the host says its run is
   * over: an end that came before the row named the child stopped nothing.
   */
  const stopIfOver = async (child: string): Promise<void> => {
    const binding = lifecycleBindings.get(child);
    const run = runOfChild(child);
    const shown = await readSession(child);
    if (!binding || !shown || (shown.running ?? shown.outcome === undefined)) return;
    await observeLifecycle(child, binding.parentID, "stopped", binding, false, undefined, run);
  };

  /** Reconcile observed children and lead-settled stops before reserving a new launch. */
  const reconcilePending = async (coordinator: string): Promise<void> => {
    for (const pending of pendingOf(coordinator)) await reconcileOne(pending);
    // A refusal names the running children with the agent each runs as now.
    const listed = new TaskStore(root).listTasks();
    const children = rowsOf(listed.ok ? listed.data : [])
      .filter(
        ({ task, entry }) =>
          isUncertainWorker(entry.data.state) && workerCoordinatorFor(task, entry) === coordinator,
      )
      .flatMap(({ entry }) => handleOf(entry) ?? []);
    for (const child of await Promise.all(children.map(readSession)))
      if (child?.agent) childAgents.set(child.id, child.agent);
  };

  const reconcileOne = async (pending: PreparedDispatch): Promise<void> => {
    const { coordinator } = pending;
    const task = new TaskStore(root).readTask(pending.taskId);
    const row = task.ok && task.data.workers.find((worker) => worker.id === pending.workerId);
    // It lets its worker go, but its call is still open.
    if ((row && row.data.state === "stopped") || lapsed(pending))
      return void Object.assign(pending, { taskId: "", workerId: "" });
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
      !commitDispatchStart(pending, info.id, Boolean(info.outcome))
    )
      return;
    const terminal = info.outcome !== undefined || pending.completionReport !== undefined;
    if (!terminal) return stopIfOver(info.id);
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
      row ? runOf(row) : undefined,
    );
    if (stopped) launches.delete(pending);
  };

  const coordinatorVeto = (coordinator: string): string | null => {
    const listed = new TaskStore(root).listTasks();
    if (
      listed.ok &&
      rowsOf(listed.data).some(
        ({ entry }) =>
          (entry.data.state === "cancelling" || entry.data.state === "unknown") &&
          assignedBy(entry, coordinator),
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
  const continueStopped = (
    coordinator: string,
    event: V2ToolEvent,
    child: V2SessionInfo,
    look: Look | null,
  ): void => {
    const store = new TaskStore(root);
    const listed = store.listTasks();
    if (!listed.ok) throw new LaunchRefused(`recovery_required: ${listed.error}`);
    const rows = rowsOf(listed.data).filter(
      ({ task, entry }) =>
        handleOf(entry) === child.id && workerCoordinatorFor(task, entry) === coordinator,
    );
    const active = rows.filter(({ task }) => task.status === "active");
    if (active.some(({ entry }) => entry.data.state === "running")) return;
    // A native agent's child that has no worker goes on without one.
    const runsAs = child.agent ?? childAgents.get(child.id);
    const asked = record(event.input).agent ?? runsAs;
    if (active.length === 0 && runsAs && isNativeAgent(runsAs) && isNativeAgent(asked)) return;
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
    const known = (last ?? rows.at(-1)) ? workplaceOf((last ?? rows.at(-1)!).entry) : null;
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
      const goesOn = { workerId: last?.entry.id, child: child.id };
      const holder = keeperOf(listed.data, worktree, look, goesOn);
      if (holder) throw new LaunchRefused(heldWorktree(coordinator, worktree, holder));
    }
    directChildren.set(child.id, coordinator);
    const continued = last
      ? reopenedWorker(coordinator, last, worktree, event.id, leaseFor(event.id, child))
      : adoptedWorker(coordinator, event, child, worktree);
    lifecycleBindings.set(child.id, { parentID: coordinator, ...continued });
    lastReports.set(event.id, last?.entry.data.report ?? null);
    continuedFrom.set(child.id, child);
  };

  type Continued = { taskId: string; workerId: string };

  const reopenedWorker = (
    coordinator: string,
    last: Candidate,
    worktree: string | null,
    callID: string,
    lease: Lease | null,
  ): Continued => {
    if (!reopenWorker(coordinator, last, worktree, callID, lease))
      throw new LaunchRefused(
        `recovery_required: worker ${last.entry.id} could not be reopened (its task changed meanwhile); launch again unchanged`,
      );
    return { taskId: last.task.id, workerId: last.entry.id };
  };

  const adoptedWorker = (
    coordinator: string,
    event: V2ToolEvent,
    child: V2SessionInfo,
    worktree: string | null,
  ): Continued => {
    const current = currentTaskId(new TaskStore(root));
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
    const lease = leaseFor(event.id, child);
    const call = [callLine(event.id), ...(lease ? [leaseLine(lease)] : [])].join("\n");
    const made = assignTarget(coordinator, current, event.input, target, call);
    if ("refused" in made) throw new LaunchRefused(made.refused);
    const pending = launchOf(coordinator, event.id, event.input, {
      taskId: made.task.id,
      workerId: made.entry.id,
      worktree,
      auto: true,
    });
    if (!commitDispatchStart(pending, child.id)) {
      releaseLaunch(pending);
      throw new LaunchRefused(
        "recovery_required: Workit could not record this child as a worker (its task changed meanwhile); launch again unchanged",
      );
    }
    return { taskId: made.task.id, workerId: made.entry.id };
  };

  /** The refusal of an implementer launch on a worktree a live worker holds, or null. */
  const heldTarget = (coordinator: string, input: unknown, look: Look | null): string | null => {
    if (judgeAgentOf(input) !== null || isNativeAgent(record(input).agent)) return null;
    if (launchAssignment(input).role !== "implementer") return null;
    const worktree = launchTarget(root, input).target?.worktree;
    const listed = new TaskStore(root).listTasks();
    const holder = worktree && listed.ok ? keeperOf(listed.data, worktree, look) : null;
    return worktree && holder ? heldWorktree(coordinator, worktree, holder) : null;
  };

  /**
   * Lets a follow-up to a running worker through. An implementer's row names
   * it first, unless a run is to come there already: from here the end of the
   * run it was sent to does not free the worktree.
   */
  const sendFollowUp = (
    lead: string,
    { task, entry }: Candidate,
    callID: string,
    child: V2SessionInfo,
  ): void => {
    if (entry.data.assignment.role === "implementer") {
      // A first run has no outcome until it ends: that tells where the host does not say.
      const lasts = child.running ?? (child.outcome === undefined || runOf(entry) > 1);
      const lease = leaseFor(callID, child);
      const written = changeWorker(task.id, entry.id, (row) =>
        withLease(
          openCallOf(row) === undefined ? withCall(row, (lasts ? FOLLOW_UP : LATE) + callID) : row,
          lease,
        ),
      );
      if (!written)
        throw new LaunchRefused(
          `recovery_required: Workit could not record this follow-up to worker ${entry.id} (its task changed meanwhile); launch again unchanged`,
        );
      if (lasts) openFollowUps.set(callID, child.id);
      lifecycleBindings.set(child.id, { parentID: lead, taskId: task.id, workerId: entry.id });
    }
    followUps.set(child.id, child.busy);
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
      const live = rowsOf(listed.ok ? listed.data : []).filter(
        ({ task, entry }) =>
          entry.data.state === "running" &&
          handleOf(entry) === childID &&
          workerCoordinatorFor(task, entry) === coordinator,
      );
      const running = live.length === 1;
      const asked = record(event.input).agent;
      const runsAs = child.agent ?? childAgents.get(child.id) ?? null;
      if (
        typeof asked === "string" &&
        !JUDGE_AGENTS.has(asked) &&
        ((runsAs !== null && JUDGE_AGENTS.has(runsAs)) || isJudge(coordinator, child.id))
      )
        throw new LaunchRefused(judgeStays(child.id, runsAs, asked));
      // A judge launched without an assignment (#1150) continues like any native child.
      if (running) sendFollowUp(coordinator, live[0], event.id, child);
      if (running || isJudge(coordinator, child.id) || !ownsActiveTask(coordinator)) return;
      await reconcilePending(coordinator);
      // The host is asked about other workers there: meanwhile this child can start or end a run.
      let shown = child;
      await withLook(
        (look) => continueStopped(coordinator, event, shown, look),
        async () => void (shown = (await readSession(child.id)) ?? shown),
      );
      return;
    }
    await settleAtLaunch(coordinator);
    // Native subagent use outside Workit stays unmanaged: no slot, no veto,
    // only the direct-child lineage rule and the worktrees live workers hold.
    if (!ownsActiveTask(coordinator)) {
      const lead = await trustedLead(coordinator);
      if (!lead) throw new LaunchRefused(lineageDenial(await readSession(coordinator), root));
      const held = await withLook((look) => heldTarget(coordinator, event.input, look));
      if (held !== null) throw new LaunchRefused(held);
      return;
    }
    await reconcilePending(coordinator);
    const veto = coordinatorVeto(coordinator);
    if (veto) throw new LaunchRefused(veto);
    const lead = await trustedLead(coordinator);
    if (!lead) throw new LaunchRefused(lineageDenial(await readSession(coordinator), root));
    const judge = judgeAgentOf(event.input) !== null;
    // No await from the last look to the reservation: concurrent calls reserve in turn.
    const prepared = await withLook((look) =>
      prepareDispatch(coordinator, event.id, event.input, judge, look),
    );
    if (prepared === "unmanaged" || prepared === "prepared") return;
    // A judge (workit-verifier, workit-reviewer, workit-decider) needs no slice assignment, as on Claude Code (#1150).
    if (prepared === "unassigned" || (judge && prepared === "unbound")) return;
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
      const { sessionID, id, input } = event;
      // One let through without a worker counts too (bindCreatedSession).
      const known = pendingOf(sessionID).some((open) => open.callID === id);
      const { sessionID: continued } = record(input);
      if (continued !== undefined) {
        openCalls.set(id, sessionID);
        knownCalls.set(id, String(continued));
      } else if (!known) launches.add(launchOf(sessionID, id, input));
    } catch (error) {
      if (error instanceof LaunchRefused) spoolDenial("opencode", error.message);
      throw error;
    }
  };

  const executeAfter = async (event: V2ToolAfterEvent): Promise<void> => {
    if (event.tool !== "subagent") return;
    const coordinator = event.sessionID;
    const { agent, sessionID: continued } = record(event.input);
    const metadata = event.status === "completed" ? record(event.result.metadata) : {};
    const child = sessionIDOf(metadata.sessionID ?? metadata.sessionId);
    const open = launchesOf(coordinator).findLast(
      ({ callID, failed }) => callID === event.id && !failed,
    );
    const generation = open?.workerId ? open : heldLaunch(coordinator, event.id, event.input);
    // Before any await: a session.created handled meanwhile knows this child.
    if (child && continued === undefined && typeof agent === "string")
      childAgents.set(child, agent);
    if (open && open !== generation && (child || event.status === "error")) launches.delete(open);
    if (event.status === "error" && !generation && continued === undefined)
      if (open || !holdIsOver(startedAt))
        rememberFailed(open ?? launchOf(coordinator, event.id, event.input));
    const run = child ? runOfChild(child) : undefined;
    const sent = openFollowUps.delete(event.id);
    openCalls.delete(event.id);
    if (continued !== undefined) knownCalls.set(event.id, String(continued));
    // After a reload only the rows tell which call this is.
    if (continued !== undefined) toCome ??= readToCome();
    if (event.status === "error" && continued !== undefined) {
      followUps.delete(String(continued));
      settleFollowUp(String(continued), event.id);
      dropLeases(String(continued), ({ callID }) => callID === event.id);
      // The start of a child that runs may have come while no plugin listened.
      if ((await readSession(String(continued)))?.running !== true)
        undoContinuation(String(continued), event.id);
      lastReports.delete(event.id);
    }
    // While a continued child runs, its session still shows the last run's
    // outcome: only this call's output or the run's own event ends it.
    const continues = continued !== undefined;
    let started = false;
    let terminalObserved = false;
    let terminalObservationRequired = false;
    let childSession: V2SessionInfo | null = null;
    if (event.status === "completed") {
      const output = contentText(event.result.content);
      const completedOutput = /<subagent\b[^>]*\bstate="completed"/.test(output);
      if (child) {
        if (generation && !childTakenElsewhere(generation, child)) generation.childID = child;
        childSession = await readSession(child);
        if (continues) {
          const { running, busy } = childSession ?? {};
          // The run the message was sent to took it, and every one before it: no other is to come.
          dropLeases(child, (lease) =>
            completedOutput
              ? lease.callID === event.id
              : running === true && busy === lease.busy && !openCalls.has(lease.callID),
          );
          const waits = toCome?.get(child);
          const heard = followUpOf(waits?.call) === event.id;
          const took = sent
            ? running !== false && busy === followUps.get(child)
            : heard && running !== false;
          if (took || completedOutput) settleFollowUp(child, event.id, took ? "took" : undefined);
          else {
            if (sent || heard) settleFollowUp(child, event.id, "late");
            // Accepted before a reload, its run is owed all the same.
            if (waits && waits.call === event.id) waits.owed = true;
          }
        }
        if (
          parentOf(childSession) === coordinator &&
          sameWorkspace(root, childSession?.directory)
        ) {
          directChildren.set(child, coordinator);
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
          if (generation) started = commitDispatchStart(generation, child, terminal);
          if (started && !terminal) await stopIfOver(child);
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
          const report: CompletionReport | undefined = canReportCompletion
            ? {
                outcome: "completed",
                summary: output.trim() || "Native worker completed.",
                evidenceIds: [],
                findingIds: [],
              }
            : undefined;
          if (report && generation) generation.completionReport = report;
          terminalObserved = await observeLifecycle(
            completedChild,
            coordinator,
            "stopped",
            binding,
            false,
            report,
            run,
          );
        }
      }
    }
    if (generation && event.status === "error" && generation.childID === null) {
      releaseLaunch(generation);
      return;
    }
    // A result that names no child, or one not verified yet, proves nothing:
    // keep the correlation until a child binds or the lead settles stop.
    if (
      generation &&
      (event.status === "error" || !started || (terminalObservationRequired && !terminalObserved))
    )
      return;
    if (generation) launches.delete(generation);
  };

  /**
   * A created child binds a worker only when exactly one launch that can still
   * be open fits its title (the call's description) and agent, of every launch
   * of its lead: with a worker, without one, or failed. Otherwise (two launches
   * with one title too, on purpose), and while a launch from before this start
   * may be open, its call's result says whose it is.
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
    const agent = data.agent ?? (await readSession(sessionID))?.agent ?? null;
    // Its call's result came first and says what it is.
    if (directChildren.has(sessionID) || childAgents.has(sessionID)) return;
    directChildren.set(sessionID, parentID);
    if (agent !== null) childAgents.set(sessionID, agent);
    const fits = launchesOf(parentID).filter(
      (launch) =>
        launch.childID === null &&
        (agent === null || launch.agent === null || launch.agent === agent) &&
        (title === null || launch.title === null || [launch.title, launch.asked].includes(title)),
    );
    const [match] = fits;
    if (heldBeforeStart(parentID)) return;
    if (fits.length !== 1 || match.workerId === "" || !holdIsOver(startedAt)) return;
    if (match.failed) return settleLateChild(match, sessionID);
    commitDispatchStart(match, sessionID);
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
    const worktree = workplaceOf(row);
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
    const sessionID = sessionIDOf(record(event.data).sessionID);
    const starts = type === "session.execution.started";
    // Taken before any runs: one that fails again owes its end anew.
    const due = [...owedEnds].filter(([owing]) => terminal || (owing === sessionID && !starts));
    for (const [, write] of due) await write();
    if (sessionID && (starts || terminal || type === "session.step.started"))
      await settleForgotten(sessionID, type);
    // A lead that steps on or ends is past every call it made: one with no result may never start a run.
    if (starts || terminal || type === "session.step.started")
      for (const [call, lead] of openCalls)
        if (lead === sessionID) {
          openCalls.delete(call);
          knownCalls.delete(call);
        }
    if (!starts && !terminal && type !== "session.deleted") return;
    if (!sessionID) return;
    if (terminal) endedLeads.add(sessionID);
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
    if (await isOfOlderRun(sessionID, starts)) return;
    if (starts && [toCome, continuedFrom, followUps].some((map) => map?.has(sessionID)))
      continuationRuns(sessionID);
    if (terminal) continuedFrom.delete(sessionID);
    if (starts && binding) runFollowUp(sessionID, binding);
    const state = starts ? "running" : "stopped";
    await observeLifecycle(sessionID, binding?.parentID ?? "", state, binding);
  };

  return {
    directChildren,
    executeBefore,
    executeAfter,
    handleEvent,
    pendingLaunch: (coordinator: string) => pendingOf(coordinator).length > 0,
    workerCancelled: (workerId: string) => {
      const listed = new TaskStore(root).listTasks();
      const row = rowsOf(listed.ok ? listed.data : []).find(({ entry }) => entry.id === workerId);
      if (!row) return;
      const child = childOf(row.entry);
      if (child) dropLeases(child, () => true);
      // A repeated cancel is a new word: what the host showed before it no longer counts.
      changeWorker(row.task.id, workerId, (entry, _, recordedAt) =>
        entry.data.state !== "stopped" || entry.recordedAt === recordedAt
          ? entry
          : { ...entry, recordedAt },
      );
    },
  };
};
