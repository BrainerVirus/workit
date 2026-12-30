import { realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { delegationMaxDepth } from "@workit-dev/core/src/core/config";
import {
  TaskStore,
  WorkitCore,
  newId,
  type TaskRecord,
  type WorkspaceRecord,
} from "@workit-dev/core/src/core";
import {
  isBindingRefused,
  mintBinding,
  parseBindingLine,
  repoIdentity,
} from "@workit-dev/core/src/core/lineage";
import {
  parseWorktreeLine,
  worktreeLine,
  type WorkerBinding,
} from "@workit-dev/core/src/core/worker-binding";
import { childSessionId } from "@workit-dev/core/src/host-session";
import { workerOrders } from "@workit-dev/core/src/worker-orders";
import { holdsLiveState, isUncertainWorker } from "@workit-dev/core/src/core/workers";
import { selectFanout } from "@workit-dev/core/src/fanout";
import { currentBranch, worktreeTree } from "@workit-dev/core/src/git/rev";
import { nativeWorkerFor, workerCoordinatorFor, type DirectChildren } from "../tools/workit";
import { CONTINUATION_LINE } from "../runtime";
import { keepNote } from "./shell";
import { sameWorkspace } from "../shared/session";
import { spoolDenial } from "@workit-dev/core/src/hooks/deny-spool";
import { endSession, reapAtStart } from "@workit-dev/core/src/hooks/teardown";
import { triggerAutoGc } from "@workit-dev/core/src/hooks/auto-gc";
import { endLiveSession } from "@workit-dev/core/src/core/live-session";
import { redactProse, redactText } from "@workit-dev/core/src/forge/redact";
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
import { createTurnWatch } from "./model-limit";
import {
  childOf,
  hasRun,
  holdIsOver,
  holdLine,
  holdOf,
  holds,
  isAwaited,
  isLaunching,
  isLeaseLine,
  LAUNCH_HOLD_MINUTES,
  leaseLine,
  leasesOf,
  rebased,
  rescoped,
  runOrigin,
  runsBy,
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
  /** The text of the session's last answer; null when it has none. */
  lastAnswer?: (sessionID: string) => Promise<string | null>;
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
  /** When the host made it (epoch ms). */
  created?: number;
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
  completionReport?: Report;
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

type Worker = TaskRecord["workers"][number];
type Report = NonNullable<Worker["data"]["report"]>;
type Candidate = { task: TaskRecord; entry: Worker };
type Holder = Candidate & { why: HoldReason; child: ChildFacts | null };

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
type Look = { worktree: string; rows: string; children: Map<string, ChildFacts>; at: number };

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

/** Helper agents that only read: the ones a judge may launch, and a worker without a note (#1141). */
const READ_ONLY_NESTED_AGENTS = new Set(["explore"]);
const NAMED_ROLE =
  /^[ \t]*ROLE:[ \t]*(?:(verifier|reviewer|decider)|implementer|babysit(?:ter)?)\b/imu;
/** Said beside a helper that may write, or one more level down (#1514). */
const NESTED_ADVICE =
  'workit: Workit keeps no worker for a helper of a helper: its edits land in this worker\'s worktree and nobody reviews them apart. Give a helper only reading (agent "explore"), one level down, and ask the coordinator for another worker when the work must change files.';

const realPathOf = (value: string): string => {
  try {
    return realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
};

const judgeAgentOf = (input: unknown): string | null => {
  const agent = record(input).agent;
  return typeof agent === "string" && JUDGE_AGENTS.has(agent) ? agent : null;
};

/** The exact workit_worker call that assigns `assignment` on this branch's task, run as printed. */
const assignCall = (
  { role, objective }: { role: string; objective: string },
  /** What the objective must hold in full for the next launch to find the worker. */
  name = "",
): string =>
  `workit_worker ${JSON.stringify({
    action: "assign",
    role,
    objective: wellFormed(objective.slice(0, Math.max(MAX_OBJECTIVE, name.length))),
    stoppingCondition: "report when done",
  })}`;

/** `text` with a half character that a cut left replaced: the ledger refuses one. */
const wellFormed = (text: string): string => Buffer.from(text).toString();

/** Most characters of an objective a refusal prints. */
const MAX_OBJECTIVE = 40;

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
    objective: redactText(described || "the work this subagent launch describes").slice(0, 200),
    stoppingCondition: "report back to the coordinator when the objective is met or blocked",
  };
};

/**
 * What continues the work of a worker that already reported: its fanout
 * slice's resume brief; with no slice, a judge's next round is a new judge
 * launch, and any other worker's the exact assignment of a fresh one.
 */
const continueWith = (
  assignment: { role: string; objective: string },
  directory: string | undefined,
  root: string,
): string => {
  const brief = resumeBriefCommand(root, directory);
  if (brief) return `continue the slice with a fresh worker: ${brief}`;
  if (assignment.role === "reviewer")
    return "for another round, launch a new workit-verifier (or workit-reviewer) subagent without a sessionID: a judge needs no worker assignment";
  return `continue with a fresh worker: ${assignCall(assignment)}, then launch a new subagent without a sessionID`;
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
  `subagent ${JSON.stringify({ sessionID: childID, agent, description: "Next round", prompt: "<its next work>" })}`;

/** The exact workit_worker call that cancels `entry`. */
const cancelCall = (entry: { id: string }, reason: string): string =>
  `workit_worker ${JSON.stringify({ action: "cancel", workerId: entry.id, reason })}`;

/** Why a judge is not continued as `asked`, with the call for each thing the lead may want. */
const judgeStays = (childID: string, agent: string | null, asked: string): string =>
  `delegation_lineage_denied: this child is a judge (${agent ?? "its launch says so"}) and never becomes ${clip(asked, 40)}; for another round of it: ${continueCall(childID, agent ?? ROLE_AGENT.reviewer)}; to have the work changed, launch a new workit-implementer subagent without a sessionID, with "WORKTREE: <the worktree>" as the prompt's first line`;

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
  return `delegation_lineage_denied: a continuation sessionID must name an existing direct child of the coordinator, and ${clip(JSON.stringify(sessionID) ?? "", 40)} names none. To start a new worker, omit sessionID and launch again with the rest unchanged: subagent ${JSON.stringify(retry)}`;
};

/** Opens a report Workit took from the child's last message: a later run's message replaces it, a worker's own never. */
const LAST_MESSAGE = "Its last message: ";
/** Most characters of that message a row keeps: the lead got the whole one from OpenCode. */
const MAX_RESULT = 2_000;

const isLastMessage = (report: Report | null): boolean =>
  report?.summary.startsWith(LAST_MESSAGE) === true;

/** `row` completed with `answer`, or with none (null), unless it runs again or its worker reported itself. */
const withResult = (row: Worker, answer: string | null): Worker => {
  const { state, report } = row.data;
  if (state !== "stopped" || (report && !isLastMessage(report))) return row;
  if (answer === null) return report ? { ...row, data: { ...row.data, report: null } } : row;
  // Masked before it is cut, so that no half of a secret stays at the edge.
  const summary = wellFormed(`${LAST_MESSAGE}${clip(redactProse(answer), MAX_RESULT)}`);
  if (report?.summary === summary) return row;
  return {
    ...row,
    data: {
      ...row.data,
      report: { outcome: "completed", summary, evidenceIds: [], findingIds: [] },
    },
  };
};

/** The row records `worktree` once, so a restarted plugin still knows who holds it. */
const recordWorktree = (entry: Worker, worktree: string | null): Worker =>
  worktree === null || worktreeOf(entry) !== null
    ? entry
    : rescoped(entry, (lines) => [...lines, worktreeLine(worktree)]);

/** The call that set a worker running again, on its row until its child is seen to run. */
const callLine = (callID: string): string => `CONTINUING CALL: ${callID}`;

/** `entry` without its lines about calls, but the leases that `stay`. */
const withoutCalls = (entry: Worker, stays: (lease: Lease) => boolean = () => false): Worker =>
  rescoped(
    withoutLeases(entry, (lease) => !stays(lease)),
    (lines) => lines.filter((line) => isLeaseLine(line) || !CONTINUATION_LINE.test(line)),
  );

/** `entry` as its child is idle: where the host cannot say so later, each waiting call's own line does. */
const idleRow = (entry: Worker, child: ChildFacts | null): Worker =>
  rescoped(entry, (lines) => [
    ...lines,
    ...leasesOf(entry)
      .map(({ callID }) => callLine(callID))
      .filter((line) => child?.heard && !lines.includes(line)),
  ]);

/** A time as a row keeps it, in whole seconds. */
const stampOf = (at: number): string => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");

/** `entry` stopped by what the host said when it was asked `at`: a run that began since is a later one. */
const stoppedRow = (
  entry: Worker,
  at: number,
  report: Report | null,
  stays?: (lease: Lease) => boolean,
): Worker => {
  const kept = withoutCalls(entry, stays);
  const data = { ...kept.data, state: "stopped" as const, report: kept.data.report ?? report };
  const recordedAt = stampOf(Math.max(at, Date.parse(entry.recordedAt)));
  return { ...kept, recordedAt, data };
};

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
  /** A continued child's last report, put back when the message it was continued with fails. */
  const lastReports = new Map<string, Report>();
  /** Whether a child runs by the events seen of it, for a host that does not say. */
  const seenRuns = new Map<string, boolean>();
  /** Children whose run this server sends events of: another server's runs send it none. */
  const runsHere = new Set<string>();
  /** The calls to a child this plugin let through or heard the result of, while their run may come. */
  const calls = new Map<string, { child: string; lead: string; open: boolean; at: number }>();
  /** What was seen of a child, beside what the host shows of it now. */
  type Seen = {
    /** When the run that was seen to start did so (epoch ms). */
    starts?: number;
    deleted?: boolean;
    report?: Report | null;
    leases?: Lease[];
  };
  /** The lead's last cancel of the worker of each child; each cancel is a new object. */
  const cancels = new Map<string, { at: number }>();
  /** Children whose rows are looked at again: once no lease of `leases` is awaited, or at the next event. */
  const unsettled = new Map<string, Seen>();
  /** Workers just stopped because their child's run was over, whose rows have yet to get its answer. */
  const resultsDue = new Map<string, { taskId: string; child: string; tries: number }>();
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
  /** The worker each child was bound to by this plugin. */
  const workerOf = new Map<string, string>();
  /** A launch nothing was heard of for so long that it no longer holds its worktree. */
  const lapsed = (pending: PreparedDispatch): boolean =>
    pending.worktree !== null && pending.childID === null && holdIsOver(pending.at);
  const now = () => stampOf(Date.now());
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
      // A host that never answers must not keep an event or a launch waiting.
      const late = setTimeout(ANSWERS_MS, null, { ref: false });
      const info = await Promise.race([deps.getSession(sessionID), late]);
      if (!info || typeof info !== "object" || info.id !== sessionID) return null;
      return info;
    } catch {
      return null;
    }
  };

  /** The child's last answer; undefined when it has none, null when the host did not say. */
  const answerOf = async (child: string): Promise<string | undefined | null> => {
    try {
      const late = setTimeout(ANSWERS_MS, null, { ref: false });
      const said = deps.lastAnswer?.(child).then((text) => text?.trim() || undefined);
      return await Promise.race([said, late]);
    } catch {
      return null;
    }
  };

  const isTrustedLead = (session: V2SessionInfo | null): boolean =>
    session !== null && parentOf(session) === undefined && sameWorkspace(root, session.directory);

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
      "recovery_required: unsettled launches hold every assigned worker; wait for them, or assign another worker",
      "; or release one that is gone and launch again: ",
      pendingOf(coordinator).map(({ workerId }) => cancelCall({ id: workerId }, "launch is gone")),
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
      "; or continue a running worker, this call with its fields: ",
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
    return `; or run \`${create}\` and launch with the prompt it prints`;
  };

  /** The implementer rows that name `worktree`, but for those of `except`. */
  const rowsAt = (
    tasks: TaskRecord[],
    worktree: string,
    except: { workerId?: string; child?: string } = {},
  ): Candidate[] =>
    rowsOf(tasks).filter(
      ({ entry }) =>
        entry.data.assignment.role === "implementer" &&
        entry.id !== except.workerId &&
        (childOf(entry) === null || childOf(entry) !== except.child) &&
        workplaceOf(entry) === worktree,
    );

  /** Why `item` keeps its worktree; with no `child`, by its row alone. */
  const whyHeld = (
    { task, entry }: Candidate,
    child: ChildFacts | null,
    at = Date.now(),
  ): HoldReason | null => {
    // A launch whose child was seen but not bound yet holds on past its time.
    const seen = [...launches].some(
      (open) => !open.failed && open.childID && open.workerId === entry.id,
    );
    const closed = task.status === "closed";
    return holds(entry, { now: at, serverStart, child, closed, seen, calls });
  };

  /** Whether a row but `workerId`'s says that its worker is in `worktree`. */
  const isTaken = (tasks: TaskRecord[], worktree: string, workerId?: string): boolean =>
    rowsAt(tasks, worktree, { workerId }).some((item) => whyHeld(item, null) !== null);

  /**
   * Who keeps `worktree` from a new worker, by what the host said in `look`.
   * Synchronous, so nothing comes between this and the write that takes the
   * worktree; throws when the host was not asked about the rows as they are
   * now. `except`: the worker and the child that go on there.
   */
  const keeperOf = (
    tasks: TaskRecord[],
    worktree: string,
    look: Look | null,
    except: { workerId?: string; child?: string } = {},
  ): Holder | null => {
    const all = rowsAt(tasks, worktree, except);
    for (const item of all) {
      const why = whyHeld(item, null);
      if (why === "launching" || (why === "row" && childOf(item.entry) === null))
        return { ...item, why, child: null };
    }
    const rows = all.filter(({ entry }) => childOf(entry) !== null);
    if (rows.length === 0) return null;
    if (look?.worktree !== worktree || look.rows !== rowsKey(rows))
      throw new HostNotAsked(worktree, rows);
    for (const item of rows) {
      const child = look.children.get(childOf(item.entry)!) ?? null;
      // The answer says nothing of a message that could still start its run when the host was asked.
      const why = whyHeld(item, child, look.at);
      if (why === null) {
        writeRow(item, child, look.at);
        continue;
      }
      // A message no one follows any more: whether its run comes shows in a moment.
      if (why === "call" && whyHeld(item, child, look.at + STARTS_WITHIN_MS + 1) === null)
        throw new HostNotAsked(worktree, rows, STARTS_WITHIN_MS + 1);
      // One that was accepted gets one refusal; the next launch waits that moment.
      for (const { callID } of leasesOf(item.entry))
        if (!calls.get(callID)?.open) calls.delete(callID);
      return { ...item, why, child };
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
            `recovery_required: the workers of worktree ${worktree} changed each of the ${LOOKS} times Workit asked OpenCode about them; launch again unchanged in a moment, or give this work its own worktree: \`workit fanout worktree create <slice>\``,
          );
        if (wait > 0) await setTimeout(wait);
        const children = [...new Set(rows.map(({ entry }) => childOf(entry)!))];
        const facts = new Map<string, ChildFacts>();
        const began = performance.now();
        const at = Date.now();
        // Neither rejects, so an answer that comes too late goes unheard.
        const answers = children.map((child) =>
          askAbout(child, (heard) => facts.set(child, heard)),
        );
        await Promise.race([
          Promise.all([...answers, asked()]),
          setTimeout(left, undefined, { ref: false }),
        ]);
        left = Math.max(0, left - (performance.now() - began));
        look = { worktree, rows: rowsKey(rows), children: new Map(facts), at };
      }
    }
  };

  /** The lease of a message to `child`, let through now. */
  const leaseFor = (
    callID: string,
    lead: string,
    { id: child, busy = 0 }: V2SessionInfo,
  ): Lease => {
    const at = Date.now();
    calls.set(callID, { child, lead, open: true, at });
    const lease = { callID, at, busy };
    unsettled.set(child, { leases: [...(unsettled.get(child)?.leases ?? []), lease] });
    return lease;
  };

  /** Changes the rows of `child`; `change` returns the same row to leave it. */
  const changeRows = (child: string, change: (row: Worker) => Worker): void => {
    const listed = new TaskStore(root).listTasks();
    for (const { task, entry } of rowsOf(listed.ok ? listed.data : []))
      if (childOf(entry) === child && change(entry) !== entry)
        changeWorker(task.id, entry.id, change);
  };

  /** The way on from a run this server does not send events of: it may have died with its server. */
  const heldElsewhere = (coordinator: string, { task, entry, child }: Holder): string | null => {
    const id = childOf(entry);
    if (id === null || !child?.running || child.heard || runsHere.has(id)) return null;
    const at = Date.now();
    const origin = runOrigin(child, serverStart, at);
    const shown = `OpenCode shows its session ${id} still running`;
    const own =
      "use another worktree: `workit fanout worktree create <slice>`; or launch again unchanged once it is over";
    if (origin === "alive")
      return `${shown}, by a run this plugin did not see start (another OpenCode server's, or from before a plugin reload); ${own}, or after 10 minutes without a step`;
    const quiet = Math.floor((at - Math.max(child.busy ?? 0, child.updated ?? 0)) / 60_000);
    const silent = `${shown}, but no step for ${quiet} minutes (its server died, or a long tool call); ${own}; only if no other OpenCode server is open`;
    if (origin === "before" && task.status !== "closed")
      return `${silent}, ${cancelCall(entry, "its server died")}, then launch again`;
    // A cancel does not end what OpenCode shows of a run younger than this server; a new run there does.
    return workerCoordinatorFor(task, entry) === coordinator
      ? `${silent}, ${continueCall(id, agentOf(entry))}: the worktree is free after that run`
      : `${silent}, its own lead can end it, by continuing that session`;
  };

  /** What the host shows that keeps the worktree of a stopped worker, and how to go on. */
  const heldByHost = (coordinator: string, holder: Holder): string => {
    const { task, entry, why } = holder;
    const child = childOf(entry)!;
    const [what, end] =
      why === "call"
        ? [
            `a message to its session ${child} has not started a run yet`,
            `launch again unchanged in a moment; or let go of it now: ${cancelCall(entry, "message not wanted")}`,
          ]
        : [
            `OpenCode shows ${why === "busy" ? "" : "a subagent of "}its session ${child} still running`,
            `launch again unchanged once it is over; to stop it, open session ${child} in OpenCode and press Esc`,
          ];
    const other =
      workerCoordinatorFor(task, entry) === coordinator
        ? `to give it this work too, ${continueCall(child, agentOf(entry))}`
        : "or give this work its own worktree: `workit fanout worktree create <slice>`";
    return `${what}; ${end}; ${other}`;
  };

  /** Two workers never share a worktree: who holds it, and the call that goes on. */
  const heldWorktree = (coordinator: string, worktree: string, holder: Holder): string => {
    const { task, entry, why } = holder;
    const held = `recovery_required: worktree ${worktree} is held by worker ${entry.id}, which is`;
    const elsewhere = why === "row" || why === "busy" ? heldElsewhere(coordinator, holder) : null;
    if (elsewhere !== null) return `${held} ${entry.data.state}; ${elsewhere}`;
    if (why !== "row" && why !== "launching")
      return `${held} ${entry.data.state}, but ${heldByHost(coordinator, holder)}`;
    const launching = why === "launching";
    const cancel = cancelCall(entry, launching ? "launch is gone" : "its run ended");
    const lead = workerCoordinatorFor(task, entry);
    const child = handleOf(entry) ?? "ses_<its id>";
    const next = launching
      ? `wait for that launch to settle (one that never does lets go after ${LAUNCH_HOLD_MINUTES} minutes)`
      : lead !== coordinator
        ? `it belongs to another lead (session ${lead ?? "unknown"}), so give this work its own worktree: \`workit fanout worktree create <slice>\``
        : `to give it more work, continue it: ${continueCall(child, agentOf(entry))}`;
    return `${held} ${launching ? "already being launched by another subagent call" : entry.data.state}; ${next}; if that worker is gone, ${cancel}, then launch again unchanged`;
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
      refused: `recovery_required: Workit could not assign the worker for ${worktree}: ${clip(error, 120)}; assign it, then launch again unchanged: ${assignCall(assignment)}`,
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

  /** `entry` as its child runs: it keeps its worktree and clears its launch hold. */
  const startedRow = (entry: Worker, worktree: string | null): Worker =>
    recordWorktree(withHold(entry, null), worktree);

  /** Persist a worker binding on `workerId` through the core write API, optionally updating its scope description in the same write. */
  const bindWorkerRow = (
    coordinator: string,
    taskId: string,
    entry: Worker,
    scopeDescription?: string,
  ): void => {
    const store = new TaskStore(root);
    const repo = repoOf(store);
    const core = coreFor(store, coordinator);
    if (!entry.data.binding && repo !== null) {
      const minted = mintBinding({
        workerId: entry.id,
        taskKey: taskId,
        repo,
        role: entry.data.assignment.role,
        lead: coordinator,
      });
      if (
        minted.ok &&
        core.bindWorker(
          taskId,
          entry.id,
          minted.data,
          scopeDescription !== undefined ? { scopeDescription } : undefined,
        ).ok
      )
        return;
    }
    if (
      scopeDescription !== undefined &&
      scopeDescription !== entry.data.assignment.scope.description
    )
      core.updateWorker(taskId, entry.id, { scopeDescription });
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
        ? 'recovery_required: this branch has no Workit task yet; start it (workit_task start, or `workit task start "<objective>"`), then assign a worker on it with workit_worker and launch again'
        : `recovery_required: no assigned Workit worker fits this launch (they are branch-scoped); assign one, then launch again: ${assignCall(launchAssignment(input))}`;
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
      .map(({ entry }) => cancelCall(entry, "stale"));
    return stale.length > 0
      ? listing(base, "; or cancel your stale workers on other tasks: ", stale)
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
    const refused = `recovery_required: this launch's \`WORKER: ${clip(name, 40)}\` names no free worker and not the slice of ${target.worktree}; launch again with \`WORKER: ${target.slice?.id ?? path.basename(target.worktree)}\` and Workit assigns the worker`;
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
    const parsedBinding = parseBindingLine(prompt);
    if (isBindingRefused(parsedBinding)) return { refused: parsedBinding.text };
    const carried = parsedBinding;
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
    }
    const veto = coordinatorVeto(coordinator);
    if (veto) return { refused: veto };
    if (native) {
      role = eligible[0].entry.data.assignment.role;
    }
    const repo = repoOf(store);
    if (carried && carried.repo !== repo) return { refused: foreignBinding(carried, repo) };
    const target =
      judge || role === "reviewer"
        ? null
        : launchTarget(root, input, carried?.workerId ?? null).target;
    const worktree = role === "implementer" ? (target?.worktree ?? null) : null;
    if (worktree !== null) {
      const holder = keeperOf(listed.data, worktree, look);
      if (holder) return { refused: heldWorktree(coordinator, worktree, holder) };
    }
    const misplaced = target && misplacedWorker(input, target, eligible);
    if (misplaced)
      return {
        refused: `recovery_required: worker ${misplaced.workerId} is not assigned to this launch's worktree ${target.worktree}; launch it with \`WORKTREE: ${misplaced.recorded}\`, or keep the worktree and launch with \`WORKER: ${target.slice?.id ?? path.basename(target.worktree)}\``,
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
      const asked = launchAssignment(input);
      return {
        refused: `recovery_required: this launch's BINDING: line names worker ${clip(name, 40)}, and no free assigned worker on the current branch's task has that id or slice name; assign it, then launch again with the brief unchanged: ${assignCall({ ...asked, objective: `${name}: ${asked.objective}` }, name)}`,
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
            refused: `recovery_required: worker ${match.workerId} is already being launched by another subagent call; wait for it to settle, or ${cancelCall({ id: workerId }, "launch is gone")} before launching it again`,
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

  /** Updates worker `workerId`'s operational fields via core; `change` returns the same row to leave it. */
  const changeWorker = (
    taskId: string,
    workerId: string,
    change: (row: Worker, task: TaskRecord, now: string) => Worker,
  ): boolean =>
    coreFor(new TaskStore(root), "opencode").updateWorker(taskId, workerId, (row, task, at) => {
      const next = change(row, task, at);
      if (next === row) return null;
      return {
        state: next.data.state,
        report: next.data.report,
        scopeDescription: next.data.assignment.scope.description,
        recordedAt: next.recordedAt,
      };
    }).ok;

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
      (late.worktree !== null && isTaken(listed.data, late.worktree));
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

  /**
   * Sends a message to the child of `item`: its lease goes on the row, and a
   * worker that is not running runs again. False when that was not written.
   */
  const sendTo = (
    lead: string,
    { task: { id: taskId }, entry }: Candidate,
    worktree: string | null,
    callID: string,
    child: V2SessionInfo,
  ): boolean => {
    const lease = leaseFor(callID, lead, child);
    let sent = false;
    let restarted: Worker | null = null;
    const written = changeWorker(taskId, entry.id, (row, task, recordedAt) => {
      restarted = null;
      const { state, report } = row.data;
      sent = state === "running" || (state === "stopped" && task.status === "active");
      if (!sent) return row;
      if (state === "running") return withLease(row, lease);
      if (report) lastReports.set(child.id, report);
      const started = startedRow(row, worktree);
      const kept = withoutCalls(started, (old) => isAwaited(old, calls));
      const next = withLease(
        rescoped(kept, (lines) => [...lines, callLine(callID)]),
        lease,
      );
      const updated = {
        ...next,
        recordedAt,
        data: { ...next.data, state: "running" as const, report: null },
      };
      restarted = updated;
      return updated;
    });
    if (written && sent) {
      if (restarted && !(restarted as Worker).data.binding) bindWorkerRow(lead, taskId, restarted);
      return true;
    }
    calls.delete(callID);
    return false;
  };

  /** What is known of `child`: the host's word, else what its events said. */
  const factsOf = (child: string, shown: V2SessionInfo): ChildFacts => {
    const { running, busy, updated } = shown;
    return running === undefined
      ? { running: seenRuns.get(child), heard: true }
      : { running, busy, updated };
  };

  /** Whether a call this plugin knows of stands for the message, so that its worker shows as running. */
  const isFollowed = (lease: Lease): boolean => calls.has(lease.callID) && isAwaited(lease, calls);

  /**
   * Writes whether the worker of `item` runs: `running` while its child does or
   * a message this plugin follows waits, else `stopped`; the lease of any other
   * message stays, and holds the worktree for its moment. Only a start runs a
   * stopped worker again: a cancel holds for the run it came in. `at` is when
   * the host was asked. False when the row is not as in `item` any more, or was
   * not written.
   */
  const writeRow = (
    { task, entry }: Candidate,
    child: ChildFacts | null,
    at: number,
    { starts, deleted = false, report = null }: Seen = {},
  ): boolean => {
    const shown = deleted ? null : runsBy(entry, { now: at, serverStart, child, calls });
    const ran = (lease: Lease) => child !== null && hasRun(lease, child, calls, starts);
    const follows = leasesOf(entry).some((lease) => isFollowed(lease) && !ran(lease));
    const runs = shown === "call" && !follows ? null : shown;
    if (runs === undefined || (runs === "call" && entry.data.state === "stopped")) return true;
    if (runs !== null && entry.data.state === "cancelling") return true;
    if (runs === "busy" && entry.data.state === "stopped") {
      if (starts === undefined || task.status !== "active") return true;
      // The stop came after this start; a row keeps whole seconds, and only the host says a run still goes on.
      if (!child?.heard && starts < Date.parse(entry.recordedAt)) return true;
      const worktree = workplaceOf(entry);
      const listed = new TaskStore(root).listTasks();
      if (!listed.ok) return false;
      if (worktree !== null && isTaken(listed.data, worktree, entry.id)) return true;
    }
    const was = JSON.stringify(entry.data);
    let same = true;
    const next = (row: Worker, recordedAt: string): Worker => {
      const { state, report: last } = row.data;
      const waits = (lease: Lease) => !deleted && isAwaited(lease, calls, at) && !ran(lease);
      if (runs === null)
        return state === "stopped" && (last || !report) ? row : stoppedRow(row, at, report, waits);
      const nextRound = runs === "call" || leasesOf(row).some(ran);
      const kept = runs === "call" ? idleRow(row, child) : withoutCalls(row, waits);
      // What an earlier run said is no result of this one.
      const stays = nextRound || (runs === "busy" && isLastMessage(last)) ? null : last;
      if (state === "running" && kept === row && stays === last) return row;
      if (runs === "call" && last) lastReports.set(childOf(row)!, last);
      const data = { ...kept.data, state: "running" as const, report: stays };
      return { ...kept, recordedAt, data };
    };
    const written = changeWorker(task.id, entry.id, (row, _, recordedAt) => {
      same = JSON.stringify(row.data) === was;
      return same ? next(row, recordedAt) : row;
    });
    // A worker the lead cancelled is stopped already, so its run's end gives it no result. One
    // stopped with a last message can have run since: its start was handled late, or not shown.
    const due = entry.data.state === "running" || isLastMessage(entry.data.report);
    if (written && same && runs === null && !deleted && due)
      resultsDue.set(entry.id, { taskId: task.id, child: childOf(entry)!, tries: 1 });
    return written && same;
  };

  /**
   * Puts the last answer of each child whose run just ended on its worker's
   * row. Apart from the write that stops the row, which waits for nothing. A
   * run that did not succeed leaves no result; a host that does not answer is
   * asked again at the next event, `LOOKS` times in all.
   */
  const keepResults = async (): Promise<void> => {
    const due = [...resultsDue];
    resultsDue.clear();
    await Promise.all(
      due.map(async ([workerId, { taskId, child, tries }]) => {
        const shown = await readSession(child);
        const over = shown?.outcome === "succeeded" && factsOf(child, shown).running !== true;
        const put = (said: string | null) =>
          changeWorker(taskId, workerId, (row, task) =>
            task.status === "closed" ? row : withResult(row, said),
          );
        if (shown && !over) {
          const bad = shown.outcome === "failed" || shown.outcome === "interrupted";
          if (bad && factsOf(child, shown).running !== true) put(null);
          return;
        }
        const answer = shown && (await answerOf(child));
        if (typeof answer === "string") put(answer);
        else if (answer === null && tries < LOOKS && !resultsDue.has(workerId))
          resultsDue.set(workerId, { taskId, child, tries: tries + 1 });
      }),
    );
  };

  /**
   * Makes the rows of `child` say what the host shows of it now. A row that
   * changed while the host was asked is asked about again; what could not be
   * read or written is due at the next event. Whether the rows are right now.
   */
  const syncRow = async (child: string, asked: Seen = {}): Promise<boolean> => {
    const seen = { ...asked };
    const before = cancels.get(child);
    for (let looks = 0; looks < LOOKS; looks += 1) {
      const listed = new TaskStore(root).listTasks();
      if (!listed.ok) break;
      const rows = rowsOf(listed.data).filter(
        ({ task, entry }) => task.status !== "closed" && childOf(entry) === child,
      );
      const at = Date.now();
      const due = unsettled.get(child);
      const shown = rows.length === 0 || seen.deleted ? null : await readSession(child);
      // A cancel wins over a look that began before it.
      if (cancels.get(child) !== before) seen.starts = undefined;
      const lead = parentOf(shown);
      const known = ({ task, entry }: Candidate) => workerCoordinatorFor(task, entry) === lead;
      if (shown && lead && sameWorkspace(root, shown.directory) && rows.every(known))
        directChildren.set(child, lead);
      else if (rows.length === 0 || shown) return unsettled.delete(child) && false;
      else if (!seen.deleted) break;
      const facts = shown && factsOf(child, shown);
      if (!rows.map((row) => writeRow(row, facts, at, seen)).every(Boolean)) continue;
      if (seen.starts !== undefined) lastReports.delete(child);
      const waits = (lease: Lease) =>
        facts !== null && isFollowed(lease) && !hasRun(lease, facts, calls, seen.starts);
      const leases = rows.flatMap(({ entry }) => leasesOf(entry)).filter(waits);
      if (leases.length > 0) unsettled.set(child, { leases });
      // What a later look left open is not settled by this answer.
      else if (unsettled.get(child) === due) unsettled.delete(child);
      return true;
    }
    unsettled.set(child, seen);
    return false;
  };

  /** Looks again at the children whose last look left something open; a mere step asks for no silent one. */
  const settleDue = async (step = false): Promise<void> => {
    const due = [...unsettled].filter(
      ([, { leases }]) => (leases || !step) && !leases?.some(isFollowed),
    );
    await Promise.all(due.map(([child, seen]) => syncRow(child, { ...seen, leases: undefined })));
  };

  /** A child can end, or start by a message, while no plugin listens: each such row is looked at once. */
  const findUnheard = async (): Promise<void> => {
    const listed = new TaskStore(root).listTasks();
    const rows = rowsOf(listed.ok ? listed.data : []).filter(
      ({ task, entry }) =>
        task.status !== "closed" &&
        childOf(entry) !== null &&
        (entry.data.state === "running" || leasesOf(entry).length > 0),
    );
    const shown = await Promise.all(rows.map(({ entry }) => readSession(childOf(entry)!)));
    for (const [at, { entry }] of rows.entries()) {
      const child = shown[at];
      const runs = runsBy(entry, { now: Date.now(), serverStart, child, calls });
      const starts =
        runs === "busy" && entry.data.state === "stopped" ? (child?.busy ?? 0) : undefined;
      if (
        child &&
        runs !== undefined &&
        (starts !== undefined || runs !== "busy") &&
        !unsettled.has(child.id)
      )
        unsettled.set(child.id, { starts, leases: leasesOf(entry) });
    }
  };

  /**
   * The persisted judge rows of `child` launched by `coordinator`, by its
   * `<lead>:<child>` handle alone (including rows on closed tasks or legacy
   * reports written before bindings were kept).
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
    // A judge keeps its binding after reporting, so continuing it on any active
    // task reuses its existing row without minting a second binding.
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
    coreFor(store, coordinator).registerJudge(
      taskId,
      minted.data,
      hostRef(childSessionId(coordinator, child)),
    );
  };

  /** A child already bound to another launch or worker never binds this one. */
  const childTakenElsewhere = (pending: PreparedDispatch, childID: string): boolean => {
    if ((workerOf.get(childID) ?? pending.workerId) !== pending.workerId) return true;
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
      if (isTaken(listed.data, pending.worktree, pending.workerId)) {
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
    const scoped = startedRow(committed.data, pending.worktree);
    bindWorkerRow(
      coordinator,
      pending.taskId,
      committed.data,
      scoped.data.assignment.scope.description,
    );
    if (!retainPending) launches.delete(pending);
    workerOf.set(childID, pending.workerId);
    return true;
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
    const { outcome } = info;
    const over = outcome !== undefined || pending.completionReport !== undefined;
    if (over) seenRuns.set(info.id, false);
    if (workerOf.get(info.id) !== pending.workerId)
      if (!commitDispatchStart(pending, info.id, over)) return;
    const report =
      outcome === "failed" || outcome === "interrupted" ? null : pending.completionReport;
    if ((await syncRow(info.id, { report })) && over) launches.delete(pending);
  };

  /** Why no worker is launched while the stop of a cancelled one is not known, with the calls that settle it. */
  const coordinatorVeto = (coordinator: string): string | null => {
    const listed = new TaskStore(root).listTasks();
    const unclear = rowsOf(listed.ok ? listed.data : []).filter(
      ({ task, entry }) =>
        // A closed task takes no cancel.
        task.status !== "closed" &&
        (entry.data.state === "cancelling" || entry.data.state === "unknown") &&
        assignedBy(entry, coordinator),
    );
    if (unclear.length === 0) return null;
    return listing(
      "recovery_required: a cancelled worker remains uncertain; confirm that it stopped, then launch again",
      ": ",
      unclear.map(({ entry }) => cancelCall(entry, "its run ended")),
    );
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
    const live = active.find(({ entry }) => entry.data.state === "running");
    if (live) return sendOrRefuse(coordinator, live, null, event.id, child);
    // A native agent's child that has no worker goes on without one.
    const runsAs = child.agent ?? childAgents.get(child.id);
    const asked = record(event.input).agent ?? runsAs;
    if (active.length === 0 && runsAs && isNativeAgent(runsAs) && isNativeAgent(asked)) return;
    const unclear = active.find(({ entry }) => entry.data.state !== "stopped");
    if (unclear)
      throw new LaunchRefused(
        `recovery_required: worker ${unclear.entry.id} of this child is ${unclear.entry.data.state}; ${cancelCall(unclear.entry, "its run ended")}, then launch again unchanged`,
      );
    const judged = active.find(({ entry }) => entry.data.assignment.role === "reviewer");
    if (judged) {
      const dirty = child.directory ? (worktreeTree(child.directory)?.dirty ?? null) : null;
      if (holdsLiveState("stopped", dirty)) return;
      throw new LaunchRefused(
        `delegation_lineage_denied: this worker already reported and holds no live state (no running process, no uncommitted changes); ${continueWith(judged.entry.data.assignment, child.directory, root)}`,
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
    if (last) sendOrRefuse(coordinator, last, worktree, event.id, child);
    else adoptWorker(coordinator, event, child, worktree);
  };

  const sendOrRefuse = (
    lead: string,
    item: Candidate,
    worktree: string | null,
    callID: string,
    child: V2SessionInfo,
  ): void => {
    if (!sendTo(lead, item, worktree, callID, child))
      throw new LaunchRefused(
        `recovery_required: Workit could not record this message to worker ${item.entry.id} (its task changed meanwhile); launch again unchanged`,
      );
  };

  const adoptWorker = (
    coordinator: string,
    event: V2ToolEvent,
    child: V2SessionInfo,
    worktree: string | null,
  ): void => {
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
    const call = `${callLine(event.id)}\n${leaseLine(leaseFor(event.id, coordinator, child))}`;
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
   * Nested delegation (on by default; opt out with `delegation.maxDepth: 1`,
   * #1141): a worker's helper gets worker orders on line 1 and stays inside the
   * worker's worktree and scope, with no worktree or worker identity of its
   * own. One that may write, or stands deeper, runs with a note (#1514).
   * Refused: a judge, which only the coordinator launches, and below a judge
   * any helper that may write, or the judge would write through it.
   */
  const vetoNestedLaunch = async (event: V2ToolEvent, session: V2SessionInfo): Promise<void> => {
    // The caller, then each session above it, up to the coordinator's own child.
    const line = [session];
    let above = await readSession(parentOf(session)!);
    while (above && parentOf(above) !== undefined && !line.some(({ id }) => id === above!.id)) {
      line.push(above);
      above = await readSession(parentOf(above)!);
    }
    if (!isTrustedLead(above)) throw new LaunchRefused(lineageDenial(session, root));
    const lead = above!.id;
    const fields =
      typeof event.input === "object" && event.input !== null
        ? (event.input as Record<string, unknown>)
        : null;
    const continuation = fields?.sessionID;
    const agentRaw = typeof fields?.agent === "string" ? fields.agent.trim() : "";
    const prompt = typeof fields?.prompt === "string" ? fields.prompt : "";
    const selector = roleForAgentType(agentRaw, prompt);
    const role = NAMED_ROLE.exec(prompt);
    if (
      judgeAgentOf(event.input) !== null ||
      selector?.role === "verifier" ||
      selector?.role === "reviewer" ||
      selector?.role === "decider" ||
      role?.[1] !== undefined
    )
      throw new LaunchRefused(
        `delegation_lineage_denied: a worker cannot spawn a judge (${clip(agentRaw || selector?.role || "judge", 40)}): judges must be launched directly by the coordinator so verification stays independent of the author lineage`,
      );
    const reads = READ_ONLY_NESTED_AGENTS.has(agentRaw) && role === null;
    // A session whose agent the host does not say may be a judge.
    const underJudge = line.some(({ id, agent }) => {
      const runsAs = agent ?? childAgents.get(id);
      return !runsAs || JUDGE_AGENTS.has(runsAs.trim()) || isJudge(lead, id);
    });
    if (underJudge && !reads)
      throw new LaunchRefused(
        `delegation_lineage_denied: a judge changes nothing, so it may only spawn a read-only helper (agent "explore"), not ${agentRaw ? clip(agentRaw, 40) : "an unnamed agent"}: report what should change to the coordinator instead`,
      );
    const listed = new TaskStore(root).listTasks();
    const worker = line.at(-1)!.id;
    const parentWorker = listed.ok
      ? rowsOf(listed.data).find(
          ({ task, entry }) => task.status === "active" && childOf(entry) === worker,
        )?.entry
      : undefined;
    const parentWorktree = parentWorker ? workplaceOf(parentWorker) : null;
    const namedWorktree = parseWorktreeLine(prompt);
    if (parentWorktree !== null && namedWorktree !== null) {
      const resolvedNamed = workitWorktree(root, namedWorktree) ?? realPathOf(namedWorktree);
      if (resolvedNamed !== realPathOf(parentWorktree))
        throw new LaunchRefused(
          `delegation_lineage_denied: a helper works inside its parent worker's worktree (${parentWorktree}) and cannot target ${clip(namedWorktree, 80)}; drop that WORKTREE: line or point it at ${parentWorktree}`,
        );
    }
    if (continuation !== undefined) {
      const childID = sessionIDOf(continuation);
      const child = childID ? await readSession(childID) : null;
      if (!child || parentOf(child) !== session.id || !sameWorkspace(root, child.directory))
        throw new LaunchRefused(unknownContinuation(event.input));
      return;
    }
    if (!reads || line.length > 1)
      keepNote(event.sessionID, { kind: "context", text: NESTED_ADVICE });
    if (fields) {
      const orders = workerOrders(parentWorktree, { maxDepth: 1 });
      const trimmed = prompt.trimStart();
      let body = prompt;
      if (trimmed.startsWith("WORKER ORDERS (")) {
        const lines = trimmed.split("\n");
        let after = 1;
        while (after < lines.length && /^[ \t]+-/u.test(lines[after])) after += 1;
        body = lines.slice(after).join("\n").trimStart();
      }
      const scopePaths = (parentWorker?.data.assignment.scope.paths ?? []).filter(
        (item) =>
          item.trim() !== "" &&
          item.trim() !== "." &&
          item.trim() !== "./" &&
          item.trim() !== "*" &&
          item.trim() !== "**" &&
          item.trim() !== "./**",
      );
      const contextLines: string[] = [];
      if (parentWorktree !== null && namedWorktree === null)
        contextLines.push(worktreeLine(parentWorktree));
      if (scopePaths.length > 0 && !/^[ \t]*SCOPE:/mu.test(body))
        contextLines.push(`SCOPE: ${scopePaths.join(", ")}`);
      const header = contextLines.length > 0 ? `${orders}\n${contextLines.join("\n")}` : orders;
      fields.prompt = body.trim() ? `${header}\n\n${body}` : header;
    }
  };

  /**
   * Authorize `event.sessionID` with a single `readSession` lookup: returns
   * `"lead"` for a trusted depth-0 coordinator, `"nested"` for a worker's own
   * helper launch (unless `maxDepth` is 1), or throws `LaunchRefused`.
   */
  const authorizeCaller = async (event: V2ToolEvent): Promise<"lead" | "nested"> => {
    const caller = await readSession(event.sessionID);
    if (isTrustedLead(caller)) return "lead";
    if (
      caller &&
      parentOf(caller) !== undefined &&
      sameWorkspace(root, caller.directory) &&
      delegationMaxDepth() >= 2
    ) {
      await vetoNestedLaunch(event, caller);
      return "nested";
    }
    throw new LaunchRefused(lineageDenial(caller, root));
  };

  const vetoLaunch = async (event: V2ToolEvent): Promise<void> => {
    const coordinator = event.sessionID;
    const continuation = record(event.input).sessionID;
    if (continuation !== undefined) {
      // Continuation of an existing child: no worker assignment is prepared
      // or consumed, and the child must already be an exact direct child.
      if ((await authorizeCaller(event)) === "nested") return;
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
      if (running) sendOrRefuse(coordinator, live[0], null, event.id, child);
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
    await settleDue();
    // Native subagent use outside Workit stays unmanaged: no slot, no veto,
    // only the direct-child lineage rule and the worktrees live workers hold.
    if (!ownsActiveTask(coordinator)) {
      if ((await authorizeCaller(event)) === "nested") return;
      const held = await withLook((look) => heldTarget(coordinator, event.input, look));
      if (held !== null) throw new LaunchRefused(held);
      return;
    }
    await reconcilePending(coordinator);
    if ((await authorizeCaller(event)) === "nested") return;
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
      if (continued === undefined && !known) launches.add(launchOf(sessionID, id, input));
    } catch (error) {
      if (error instanceof LaunchRefused) spoolDenial("opencode", error.message);
      throw error;
    }
  };

  const executeAfter = async (event: V2ToolAfterEvent): Promise<void> => {
    if (event.tool !== "subagent") return;
    await settleCall(event);
    await keepResults();
  };

  const settleCall = async (event: V2ToolAfterEvent): Promise<void> => {
    const { sessionID: continued } = record(event.input);
    const { metadata, content } = event.status === "completed" ? event.result : {};
    const { sessionID, sessionId } = record(metadata);
    const child = sessionIDOf(sessionID ?? sessionId);
    const output = contentText(content);
    const over = /<subagent\b[^>]*\bstate="completed"/.test(output);
    const summary = redactProse(output.trim()) || "Native worker completed.";
    const report: Report | null = over
      ? { outcome: "completed", summary, evidenceIds: [], findingIds: [] }
      : null;
    if (continued === undefined) await launchReturned(event, child, report);
    else if (event.status === "error") await messageFailed(event.id, String(continued));
    else await messageAccepted(event, child ?? String(continued), report);
  };

  /** The call of a message has no run to come: a worker that ran again for it alone is stopped as it was. */
  const messageFailed = async (callID: string, child: string): Promise<void> => {
    calls.delete(callID);
    const at = Date.now();
    const shown = await readSession(child);
    // The start of a child that runs may have come while no plugin listened.
    const runs = shown !== null && factsOf(child, shown).running === true;
    const report = lastReports.get(child) ?? null;
    changeRows(child, (row) => {
      const { description } = row.data.assignment.scope;
      const left = withoutLeases(row, (lease) => lease.callID === callID);
      const alone =
        row.data.state === "running" &&
        description.split("\n").includes(callLine(callID)) &&
        !leasesOf(left).some(isFollowed);
      const stays = (lease: Lease) => isAwaited(lease, calls);
      return alone && !runs ? stoppedRow(left, at, report, stays) : left;
    });
    await syncRow(child, { report });
  };

  /** The host has the message: the run it came in takes it, else its own run is to come, from now on. */
  const messageAccepted = async (
    { id, sessionID: lead }: V2ToolEvent,
    child: string,
    report: Report | null,
  ): Promise<void> => {
    // Until the host's answer sets its time, no refusal uses the message up.
    calls.set(id, { child, lead, open: true, at: Date.now() });
    if (report) seenRuns.set(child, false);
    const due = unsettled.get(child);
    const shown = await readSession(child);
    if (parentOf(shown) === lead && sameWorkspace(root, shown?.directory)) {
      directChildren.set(child, lead);
      // A judge no launch bound to a worker (#1150) continues as a native child.
      if (isJudge(lead, child)) {
        judgeChildren.add(child);
        registerJudge(lead, child);
      }
    }
    const { running, busy } = shown ? factsOf(child, shown) : { running: false };
    const waits = !report && running === false;
    calls.set(id, { child, lead, open: false, at: Date.now() });
    // Another call's lease is not its own to end.
    const taken = (lease: Lease): boolean => !waits && lease.callID === id;
    changeRows(child, (row) =>
      waits ? rebased(row, id, Date.now(), busy) : withoutLeases(row, taken),
    );
    // An event handled meanwhile looked at the child too, so this answer may be old.
    if (report || unsettled.get(child) !== due) return void (await syncRow(child, { report }));
    const leases = due?.leases?.filter((lease) => !taken(lease));
    if (leases?.length) unsettled.set(child, { leases });
    else if (leases) unsettled.delete(child);
  };

  const launchReturned = async (
    event: V2ToolAfterEvent,
    child: string | null,
    completed: Report | null,
  ): Promise<void> => {
    const { sessionID: coordinator, id, input } = event;
    const { agent } = record(input);
    const failed = event.status === "error";
    const open = launchesOf(coordinator).findLast(
      (launch) => launch.callID === id && !launch.failed,
    );
    const generation = open?.workerId ? open : heldLaunch(coordinator, id, input);
    // Before any await: a session.created handled meanwhile knows this child.
    if (child && typeof agent === "string") childAgents.set(child, agent);
    if (open && open !== generation && (child || failed)) launches.delete(open);
    if (failed) {
      if (generation?.childID === null) releaseLaunch(generation);
      else if (!generation && (open || !holdIsOver(startedAt)))
        rememberFailed(open ?? launchOf(coordinator, id, input));
      return;
    }
    // A result that names no child, or one not verified yet, proves nothing:
    // keep the correlation until a child binds or the lead settles stop.
    if (!child) return;
    if (generation && !childTakenElsewhere(generation, child)) generation.childID = child;
    const shown = await readSession(child);
    const outcome = shown?.outcome;
    const over = outcome !== undefined || completed !== null;
    if (over) seenRuns.set(child, false);
    const report = outcome === "failed" || outcome === "interrupted" ? null : completed;
    if (report && generation) generation.completionReport = report;
    if (parentOf(shown) === coordinator && sameWorkspace(root, shown?.directory)) {
      directChildren.set(child, coordinator);
      if (!generation && judgeAgentOf(input) !== null) {
        judgeChildren.add(child);
        registerJudge(coordinator, child);
      }
      const target = generation ? null : launchTarget(root, input).target;
      if (target) unmanagedWorktrees.set(child, target.worktree);
      if (generation && !commitDispatchStart(generation, child, over)) return;
    } else if (generation) return;
    // Its run can be over by now: an end that came before the row named the child stopped nothing.
    if (!workerOf.has(child)) return;
    if ((await syncRow(child, { report })) && generation) launches.delete(generation);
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

  // OpenCode has no start or exit event: the first event this plugin sees
  // reaps orphans of dead sessions, once per interval per user (#328).
  let reaped = false;
  let looked = false;
  /** A lead that goes on is past every call it made: one with no result may never start a run. */
  const passCalls = (session: string, step: boolean, created = Date.now()): void => {
    for (const [callID, { child, lead, open, at }] of calls)
      // An event from before the call can wait in the queue.
      if (lead === session && (open ? created >= at : !step && created - at > STARTS_WITHIN_MS)) {
        // The host may have its message all the same, only now, and after a run this plugin did not see.
        if (open) changeRows(child, (row) => rebased(row, callID, Date.now(), 0));
        calls.delete(callID);
      }
  };

  const watchTurn = createTurnWatch();
  const handleEvent = async (event: V2Event): Promise<void> => {
    watchTurn(event);
    const type = event.type;
    if (typeof type !== "string") return;
    if (!reaped) {
      reaped = true;
      reapAtStart(root);
      triggerAutoGc(root);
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
    const idle = type === "session.idle";
    const sessionID = sessionIDOf(record(event.data).sessionID);
    if (!sessionID) return;
    if (idle) {
      // OpenCode sessions share one server PID, so release the checkout marker
      // as soon as the host reports the session idle (#1169).
      endLiveSession(sessionID);
      return;
    }
    const starts = type === "session.execution.started";
    if (starts || terminal) seenRuns.set(sessionID, starts);
    const step = type === "session.step.started";
    if (starts || step) runsHere.add(sessionID);
    else if (terminal) runsHere.delete(sessionID);
    if (starts || terminal || step) {
      passCalls(sessionID, step, event.created);
      if (!looked) {
        looked = true;
        await findUnheard();
      }
      await settleDue(step);
    } else if (type !== "session.deleted") {
      if (unsettled.get(sessionID)?.leases === undefined && unsettled.has(sessionID))
        await syncRow(sessionID, unsettled.get(sessionID));
      return;
    }
    if (terminal) {
      endedLeads.add(sessionID);
      endLiveSession(sessionID);
      triggerAutoGc(root);
    }
    if (type === "session.deleted") {
      const directory = event.location?.directory;
      if (typeof directory === "string" && !sameWorkspace(root, directory)) return;
      endLiveSession(sessionID);
      // A deleted session's registered processes stop, detached (#328).
      endSession({
        host: "opencode",
        session: sessionID,
        agentId: null,
        reason: "deleted",
        cwd: root,
      });
      triggerAutoGc(root);
      // Sparse deletion carries no session facts; the persisted child binding
      // is the identity proof, and only deletion may skip a live read.
      await syncRow(sessionID, { deleted: true });
    } else if (starts || terminal) {
      const { created = Date.now() } = event;
      // A start from before the lead's cancel can wait in the queue.
      const counts = starts && created > (cancels.get(sessionID)?.at ?? 0);
      await syncRow(sessionID, { starts: counts ? created : undefined });
    }
  };

  return {
    directChildren,
    executeBefore,
    executeAfter,
    handleEvent: async (event) => {
      await handleEvent(event);
      await keepResults();
    },
    pendingLaunch: (coordinator: string) => pendingOf(coordinator).length > 0,
    workerCancelled: (workerId: string) => {
      const listed = new TaskStore(root).listTasks();
      const row = rowsOf(listed.ok ? listed.data : []).find(({ entry }) => entry.id === workerId);
      if (!row) return;
      const child = childOf(row.entry);
      if (child) {
        cancels.set(child, { at: Date.now() });
        const due = unsettled.get(child);
        if (due) unsettled.set(child, { ...due, starts: undefined });
        changeRows(child, (entry) => withoutLeases(entry, () => true));
      }
      // A repeated cancel is a new word: what the host showed before it no longer counts.
      changeWorker(row.task.id, workerId, (entry, _, recordedAt) =>
        entry.data.state !== "stopped" || entry.recordedAt === recordedAt
          ? entry
          : { ...entry, recordedAt },
      );
    },
  };
};
