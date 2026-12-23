// Whether a worker keeps its worktree from the next launch. The host says
// whether its child runs, and the row's leases which messages have yet to start
// a run; the row's own state is a copy for display, and decides only where the
// host does not say (docs/agents/hosts.md).
import type { TaskRecord } from "@workit-dev/core/src/core";
import { isUncertainWorker } from "@workit-dev/core/src/core/workers";
import { worktreeOf } from "./launch-match";
import { SILENT_MS } from "./stop";

type Worker = TaskRecord["workers"][number];

/** How long a launch or a sent message that shows no run keeps its worktree. */
export const LAUNCH_HOLD_MINUTES = 10;
export const holdIsOver = (at: number, now = Date.now()): boolean =>
  now - at > LAUNCH_HOLD_MINUTES * 60_000;

/**
 * How long a message holds that no call of this plugin stands for: one from
 * before a reload, or one whose run did not come. An accepted message starts
 * its run within 163 ms (docs/agents/hosts.md, 298 calls).
 */
export const STARTS_WITHIN_MS = 1_000;

/** `entry` with the lines of its scope description, where a row keeps what this adapter must not forget, changed. */
export const rescoped = (entry: Worker, change: (lines: string[]) => string[]): Worker => {
  const { assignment } = entry.data;
  const { scope } = assignment;
  const description = change(scope.description.split("\n")).join("\n").trim();
  return description === scope.description
    ? entry
    : {
        ...entry,
        data: { ...entry.data, assignment: { ...assignment, scope: { ...scope, description } } },
      };
};

/** A launch written on its worker's row while no child is known: its call, when, who assigned it, and where. */
type LaunchHold = { callID: string; at: number; auto: boolean; worktree: string };

const HOLD_LINE = /^LAUNCHING: (\S+) (\d+) (auto|lead) (.+)$/mu;

export const holdOf = (entry: Worker): LaunchHold | null => {
  const match = HOLD_LINE.exec(entry.data.assignment.scope.description);
  return (
    match && {
      callID: match[1],
      at: Number(match[2]),
      auto: match[3] === "auto",
      worktree: match[4],
    }
  );
};

export const holdLine = ({ callID, at, auto, worktree }: LaunchHold): string =>
  `LAUNCHING: ${callID} ${at} ${auto ? "auto" : "lead"} ${worktree}`;

/** `entry` with `hold` as its one launch line; null takes the line away. */
export const withHold = (entry: Worker, hold: LaunchHold | null): Worker =>
  rescoped(entry, (lines) => [
    ...lines.filter((line) => !HOLD_LINE.test(line)),
    ...(hold ? [holdLine(hold)] : []),
  ]);

/** Whether `entry` waits for the child of a launch that still holds its worktree. */
export const isLaunching = (entry: Worker, now = Date.now()): boolean => {
  const hold = entry.data.state === "assigned" ? holdOf(entry) : null;
  return hold !== null && !holdIsOver(hold.at, now);
};

/** Where a started worker works: a start whose second write failed left only its launch line. */
export const workplaceOf = (entry: Worker): string | null =>
  worktreeOf(entry) ?? holdOf(entry)?.worktree ?? null;

/**
 * A message sent to a worker's child: its call, when it was let through, and
 * the start stamp the host showed of the child's last run then (0: it did not
 * say). The stamps are compared for equality only, so a clock that jumps
 * changes nothing.
 */
export type Lease = { callID: string; at: number; busy: number };

/** Written as a `CONTINUING CALL:` line, which the child's context leaves out (runtime.ts). */
const LEASE_LINE = /^CONTINUING CALL: hold:(\d+):([\d.]+):(\S+)$/u;

export const isLeaseLine = (line: string): boolean => LEASE_LINE.test(line);

export const leaseLine = ({ callID, at, busy }: Lease): string =>
  `CONTINUING CALL: hold:${at}:${busy}:${callID}`;

const leaseIn = (line: string): Lease | null => {
  const match = LEASE_LINE.exec(line);
  return match && { at: Number(match[1]), busy: Number(match[2]), callID: match[3] };
};

export const leasesOf = (entry: Worker): Lease[] =>
  entry.data.assignment.scope.description.split("\n").flatMap((line) => leaseIn(line) ?? []);

/** `entry` without the leases `gone` names. */
export const withoutLeases = (entry: Worker, gone: (lease: Lease) => boolean): Worker =>
  rescoped(entry, (lines) =>
    lines.filter((line) => {
      const lease = leaseIn(line);
      return lease === null || !gone(lease);
    }),
  );

/** `entry` with `lease` beside those that are not too old; null adds none. */
export const withLease = (entry: Worker, lease: Lease | null): Worker =>
  lease === null
    ? entry
    : rescoped(
        withoutLeases(entry, ({ at }) => holdIsOver(at)),
        (lines) => [...lines, leaseLine(lease)],
      );

/** `entry` with the lease of `callID` as one of `at`, after the run that began at `busy`, if that is known. */
export const rebased = (entry: Worker, callID: string, at: number, busy?: number): Worker =>
  rescoped(entry, (lines) =>
    lines.map((line) => {
      const lease = leaseIn(line);
      return lease?.callID === callID ? leaseLine({ callID, at, busy: busy ?? lease.busy }) : line;
    }),
  );

/** What the host says of a row's child. */
export type ChildFacts = {
  /** Undefined when the host does not say: before OpenCode 2.2.2, or no run yet. */
  running?: boolean;
  busy?: number;
  /** Moves at each step of a run, also for one on another server; not during a tool call. */
  updated?: number;
  /** The child's own subagents. */
  below?: ChildFacts[];
  /** `running` is what this plugin saw start or end, since the host does not say. */
  heard?: boolean;
};

/** The calls to a child this plugin let through or heard the result of; `open`: no result yet. */
type Calls = ReadonlyMap<string, { open: boolean }>;

type Facts = {
  now: number;
  /** When this OpenCode server started: a run from before it may have died with its server. */
  serverStart?: number;
  /** Null when the host was not asked or did not answer. */
  child: ChildFacts | null;
  /** The row's task is closed: the row itself holds nothing any more. */
  closed?: boolean;
  /** The child of the row's launch was seen, but is not bound yet. */
  seen?: boolean;
  calls?: Calls;
};

/** Whether the run of a sent message can still come, by its time alone. */
export const isAwaited = ({ callID, at }: Lease, calls: Calls, now = Date.now()): boolean =>
  !holdIsOver(at, now) && (calls.has(callID) || now - at <= STARTS_WITHIN_MS);

/** Whether a run came after the message was sent; `starts`: when one that was just seen to start did so. */
export const hasRun = (
  { callID, at, busy }: Lease,
  child: ChildFacts,
  calls: Calls,
  starts?: number,
): boolean =>
  !calls.get(callID)?.open &&
  // The start of an earlier run can wait in the queue.
  (busy === 0 ? starts !== undefined && (child.heard || starts >= at) : child.busy !== busy);

/** The OpenCode session of the row's child; a row of another host has none. */
export const childOf = ({ data: { session } }: Worker): string | null =>
  session?.kind === "host" && session.host === "opencode" ? session.handle : null;

export type HoldReason = "launching" | "row" | "busy" | "call" | "below";

/** Whether a run shown as going on began before this server and gave no sign of life since `row` was stopped. */
const isLeftBehind = (row: Worker, { busy = 0, updated = 0 }: ChildFacts, serverStart: number) =>
  row.data.state === "stopped" &&
  busy < serverStart &&
  // A row keeps whole seconds.
  Math.max(busy, updated) < Date.parse(row.recordedAt) + 1000;

/** How long a run may show no step before a refusal says its server may have died. */
const QUIET_MS = 10 * 60_000;

/**
 * What the stamps say of a run this server sends no events of: `alive`, a step
 * of late; else whether it began `before` this server, so that a cancel frees
 * its worktree (isLeftBehind), or `since`.
 */
export const runOrigin = (
  { busy = 0, updated = 0 }: ChildFacts,
  serverStart: number,
  now: number,
): "alive" | "before" | "since" => {
  if (now - Math.max(busy, updated) < QUIET_MS) return "alive";
  return busy < serverStart ? "before" : "since";
};

/** Whether `shown`, the row's child or one below it, is in a run that is not dead. */
const works = (row: Worker, shown: ChildFacts, { now, serverStart = 0 }: Facts): boolean =>
  shown.running === true &&
  (shown.heard ||
    // A run this server began cannot have died with its server, however long it is silent.
    (shown.busy ?? 0) >= serverStart ||
    (now - Math.max(shown.busy ?? 0, shown.updated ?? 0) < SILENT_MS &&
      !isLeftBehind(row, shown, serverStart)));

/** Whether the row's child runs (`busy`) or is about to (`call`); undefined when the host does not say. */
export const runsBy = (row: Worker, facts: Facts): "busy" | "call" | null | undefined => {
  const { child, now, calls = new Map() } = facts;
  if (childOf(row) === null || child?.running === undefined) return undefined;
  if (works(row, child, facts)) return "busy";
  const waits = (lease: Lease) =>
    (calls.has(lease.callID) || !child.heard) &&
    isAwaited(lease, calls, now) &&
    !hasRun(lease, child, calls);
  return leasesOf(row).some(waits) ? "call" : null;
};

/** Why `row` keeps its worktree from another worker; null when it does not. */
export const holds = (row: Worker, facts: Facts): HoldReason | null => {
  const { now, child, closed = false, seen = false } = facts;
  // Every role but the implementer only reads there.
  if (row.data.assignment.role !== "implementer") return null;
  if (!closed && (isLaunching(row, now) || (row.data.state === "assigned" && seen)))
    return "launching";
  const live = !closed && isUncertainWorker(row.data.state);
  const runs = runsBy(row, facts);
  // Another host's row, or a host that does not say: the row alone decides.
  if (runs === undefined) return live ? "row" : null;
  if (runs === "busy") return live ? "row" : "busy";
  if (runs === "call" && !closed) return "call";
  return child?.below?.some((shown) => works(row, shown, facts)) ? "below" : null;
};
