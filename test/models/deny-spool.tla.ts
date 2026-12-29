// The hook-denial spool protocol: concurrent hook writers creating per-burst
// O_EXCL files (`.tmp-*` -> atomic rename to `<ts>-<pid>-<rand>.jsonl`) and
// concurrent CLI drainers importing into SQLite with `INSERT OR IGNORE` by
// deterministic `dedup_key` and unlinking only after `COMMIT`; any writer or
// drainer may crash after any step.
//
// `Code:` comments name the functions in packages/workit-core/src/hooks/deny-spool.ts
// and packages/workit-core/src/store/events/record.ts.
//
// Not modelled:
// - legacy single-file `hook-denials.spool` backward-compat draining (except as
//   the planted `WRITE_MODE = "shared-append"` / `CLAIM_MODE = "pid-rename"` bugs)
// - disk-full I/O errors during write (best-effort swallow in spoolDenial)
// - SQLite schema migrations (covered by threads-store / events-store tests)

const WRITE_MODE = "tmp-rename" as "tmp-rename" | "direct-open-write" | "shared-append";
const DEDUP = "insert-or-ignore" as "insert-or-ignore" | "plain-insert";
const UNLINK_ORDER = "after-commit" as "after-commit" | "before-commit";
const CLAIM_MODE = "stateless" as "stateless" | "pid-rename";

type EventId = "e1" | "e2";
type DrainerId = "d1" | "d2";
type WriterStep = "idle" | "opened" | "done";
type FileState = "none" | "tmp" | "empty" | "ready" | "claimed" | "gone";
type DrainerStep = "idle" | "read" | "unlinked_early" | "committed";

let writer = { e1: "idle", e2: "idle" } as Record<EventId, WriterStep>;
/** Whether the event's denial line was written to disk (or to an unlinked fd in buggy modes). */
let written = { e1: false, e2: false } as Record<EventId, boolean>;
/** Per-burst file state on disk (`ready` is visible to `readBurstSpool`). */
let file = { e1: "none", e2: "none" } as Record<EventId, FileState>;
/** Shared-append mode: whether a writer's open fd points to a file already renamed & unlinked. */
let fdDetached = { e1: false, e2: false } as Record<EventId, boolean>;
/** Number of rows committed in SQLite `hook_denials` for each event. */
let dbCount = { e1: 0, e2: 0 } as Record<EventId, number>;

let drainer = { d1: "idle", d2: "idle" } as Record<DrainerId, DrainerStep>;
/** Which burst files each drainer snapshotted in `readBurstSpool`. */
let snapFile = {
  d1: { e1: false, e2: false },
  d2: { e1: false, e2: false },
} as Record<DrainerId, Record<EventId, boolean>>;
/** Which events' lines each drainer actually parsed from its snapshot. */
let snapData = {
  d1: { e1: false, e2: false },
  d2: { e1: false, e2: false },
} as Record<DrainerId, Record<EventId, boolean>>;
/** Legacy PID-claim bug: a dead drainer's claimed file whose PID was reused by a live process. */
let stranded = false;

const hasEventInFlight = (e: EventId): boolean =>
  (drainer.d1 !== "idle" && snapData.d1[e]) || (drainer.d2 !== "idle" && snapData.d2[e]);

const isOnDisk = (e: EventId): boolean => file[e] === "ready" || file[e] === "claimed";

/**
 * Code: `spoolDenial`
 * Step 1 of a hook writing a denial: creates a hidden `.tmp-*` file with O_EXCL
 * (fixed), creates an empty visible `.jsonl` file (buggy direct-open-write), or
 * opens the shared spool file (buggy shared-append).
 */
export const writerBegin = (e: EventId) => {
  if (writer[e] !== "idle") return;
  if (WRITE_MODE === "tmp-rename") {
    file[e] = "tmp";
  } else if (WRITE_MODE === "direct-open-write") {
    file[e] = "empty";
  } else {
    fdDetached[e] = false;
  }
  writer[e] = "opened";
};

/**
 * Code: `spoolDenial`
 * Step 2 of a hook writing a denial: flushes the line and atomically renames
 * `.tmp-*` -> `<ts>-<pid>-<rand>.jsonl` (fixed), writes to the already-created
 * fd (buggy direct-open-write), or appends to the open shared fd (buggy shared-append).
 */
export const writerFinish = (e: EventId) => {
  if (writer[e] !== "opened") return;
  writer[e] = "done";
  written[e] = true;
  if (WRITE_MODE === "tmp-rename") {
    file[e] = "ready";
  } else if (WRITE_MODE === "direct-open-write") {
    if (file[e] === "empty") file[e] = "ready";
    // If a drainer already unlinked the empty file, the write lands in an unlinked inode.
  } else {
    if (!fdDetached[e]) file[e] = "ready";
    // If a drainer renamed and unlinked the shared file, the append lands in an unlinked inode.
  }
};

/**
 * Code: `spoolDenial`
 * A hook writer crashes between opening `.tmp-*` and renaming; the hidden temp
 * file is invisible to `readBurstSpool` and the denial never became durable.
 */
export const writerCrash = (e: EventId) => {
  if (writer[e] !== "opened") return;
  writer[e] = "idle";
  if (file[e] === "tmp") file[e] = "none";
};

/**
 * Code: `readBurstSpool`
 * A CLI drainer scans the spool directory and snapshots visible files.
 * Under `CLAIM_MODE = "stateless"` (fixed), files stay untouched on disk.
 * Under `CLAIM_MODE = "pid-rename"` (buggy legacy), files are renamed to `.<pid>`.
 */
export const drainerRead = (d: DrainerId) => {
  if (drainer[d] !== "idle") return;
  const f1 = file.e1 === "ready" || file.e1 === "empty";
  const f2 = file.e2 === "ready" || file.e2 === "empty";
  if (!f1 && !f2) return;
  const d1 = file.e1 === "ready";
  const d2 = file.e2 === "ready";
  snapFile[d] = { e1: f1, e2: f2 };
  snapData[d] = { e1: d1, e2: d2 };
  if (CLAIM_MODE === "pid-rename") {
    if (f1) file.e1 = "claimed";
    if (f2) file.e2 = "claimed";
  }
  if (WRITE_MODE === "shared-append") {
    if (writer.e1 === "opened") fdDetached.e1 = true;
    if (writer.e2 === "opened") fdDetached.e2 = true;
  }
  drainer[d] = "read";
};

/**
 * Code: `unlinkBurstSpool`
 * Buggy ordering (UNLINK_ORDER = "before-commit"): unlinking before SQLite
 * commit loses events if the drainer crashes or fails to commit.
 */
export const drainerUnlinkEarly = (d: DrainerId) => {
  if (UNLINK_ORDER !== "before-commit") return;
  if (drainer[d] !== "read") return;
  if (snapFile[d].e1 && file.e1 !== "none") file.e1 = "gone";
  if (snapFile[d].e2 && file.e2 !== "none") file.e2 = "gone";
  drainer[d] = "unlinked_early";
};

/**
 * Code: `recordRun`
 * Commits snapshotted denials inside SQLite BEGIN IMMEDIATE using
 * INSERT OR IGNORE by dedup key (fixed) or plain INSERT (buggy).
 */
export const drainerCommit = (d: DrainerId) => {
  const ready =
    UNLINK_ORDER === "before-commit" ? drainer[d] === "unlinked_early" : drainer[d] === "read";
  if (!ready) return;
  for (const e of ["e1", "e2"] as const) {
    if (!snapData[d][e]) continue;
    if (DEDUP === "insert-or-ignore") {
      if (dbCount[e] === 0) dbCount[e] = 1;
    } else if (dbCount[e] < 2) {
      dbCount[e] += 1;
    }
  }
  if (UNLINK_ORDER === "before-commit") {
    snapFile[d] = { e1: false, e2: false };
    snapData[d] = { e1: false, e2: false };
    drainer[d] = "idle";
  } else {
    drainer[d] = "committed";
  }
};

/**
 * Code: `unlinkBurstSpool`
 * Unlinks the drained burst files after SQLite commit succeeds.
 */
export const drainerUnlinkAfterCommit = (d: DrainerId) => {
  if (drainer[d] !== "committed") return;
  if (snapFile[d].e1 && file.e1 !== "none") file.e1 = "gone";
  if (snapFile[d].e2 && file.e2 !== "none") file.e2 = "gone";
  snapFile[d] = { e1: false, e2: false };
  snapData[d] = { e1: false, e2: false };
  drainer[d] = "idle";
};

/**
 * Code: `recordRun`
 * A drainer crashes or hits SQLITE_BUSY before finishing (either before commit
 * or after commit before unlink). Under CLAIM_MODE = "pid-rename", PID reuse
 * strands the claimed file permanently.
 */
export const drainerCrash = (d: DrainerId) => {
  if (drainer[d] === "idle") return;
  if (CLAIM_MODE === "pid-rename" && (file.e1 === "claimed" || file.e2 === "claimed")) {
    stranded = true;
  }
  snapFile[d] = { e1: false, e2: false };
  snapData[d] = { e1: false, e2: false };
  drainer[d] = "idle";
};

/** Every finished denial write is either committed in SQLite, still on disk, or in flight to commit. */
export const noDroppedDenial = () =>
  (!written.e1 || dbCount.e1 >= 1 || isOnDisk("e1") || hasEventInFlight("e1")) &&
  (!written.e2 || dbCount.e2 >= 1 || isOnDisk("e2") || hasEventInFlight("e2"));

/** No denial is ever inserted more than once into `hook_denials`. */
export const noDuplicateRow = () => dbCount.e1 <= 1 && dbCount.e2 <= 1;

/** No spool file is ever permanently stranded by PID reuse after a drainer crash. */
export const noStrandedFile = () => !stranded;
