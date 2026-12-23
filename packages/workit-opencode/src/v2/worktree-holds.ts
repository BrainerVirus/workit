// Whether a worker's row keeps its worktree from the next launch: what the row
// itself says, and what the host says of its child. The row is a copy of the
// host's truth, kept by events that can come late or not at all, so a launch
// asks the host before it takes a worktree (docs/agents/hosts.md).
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
 * the start stamp the host showed of the child's last run then. The stamps are
 * compared for equality only, so a clock that jumps changes nothing.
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

const leasesOf = (entry: Worker): Lease[] =>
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

/** What the host says of a row's child. */
export type ChildFacts = {
  /** Undefined when the host does not say: before OpenCode 2.2.2, or no run yet. */
  running?: boolean;
  busy?: number;
  /** Moves at each step of a run, also for one on another server; not during a tool call. */
  updated?: number;
  /** The child's own subagents. */
  below?: ChildFacts[];
};

type Calls = Pick<ReadonlySet<string>, "has">;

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
  /** The calls of this plugin that have no result yet. */
  open?: Calls;
  /** The calls this plugin let through or heard the result of. */
  known?: Calls;
};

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

/** Why `row` keeps its worktree from another worker; null when it does not. */
export const holds = (
  row: Worker,
  {
    now,
    serverStart = 0,
    child,
    closed = false,
    seen = false,
    open = new Set<string>(),
    known = open,
  }: Facts,
): HoldReason | null => {
  // Every role but the implementer only reads there.
  if (row.data.assignment.role !== "implementer") return null;
  if (!closed) {
    if (isLaunching(row, now) || (row.data.state === "assigned" && seen)) return "launching";
    if (isUncertainWorker(row.data.state)) return "row";
  }
  // Another host's row, or a host that does not say: the row alone decides.
  if (childOf(row) === null || child?.running === undefined) return null;
  const works = (shown: ChildFacts): boolean =>
    shown.running === true &&
    now - Math.max(shown.busy ?? 0, shown.updated ?? 0) < SILENT_MS &&
    !isLeftBehind(row, shown, serverStart);
  if (works(child)) return "busy";
  const waits = ({ callID, at, busy }: Lease): boolean =>
    !holdIsOver(at, now) &&
    (known.has(callID) || now - at <= STARTS_WITHIN_MS) &&
    (open.has(callID) || child.busy === busy);
  if (!closed && leasesOf(row).some(waits)) return "call";
  return child.below?.some(works) ? "below" : null;
};
